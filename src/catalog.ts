import { page, list } from "./core";
import { z } from "zod";
import { barcodeType, validBarcode } from "./barcode";
import { recognizeLabels } from "./vision";
import {
  get,
  post,
  route,
  resource,
  id,
  str,
  qty,
  money,
  fail,
  Tx,
} from "./core";
// Both catalog queries alias products as p and bind the search term at $2.
export const productMatch = `(
  p.name ilike '%'||$2||'%' or p.sku ilike '%'||$2||'%'
  or exists (
    select from medicine_details m
    join product_active_ingredients c on c.org_id=m.org_id and c.medicine_id=m.id
    join active_ingredients a on a.org_id=c.org_id and a.id=c.ingredient_id
    where m.org_id=p.org_id and m.product_id=p.id and a.name ilike '%'||$2||'%'
  )
)`;
const forms = z
  .array(z.enum(["9", "10", "11", "13"]))
  .max(4)
  .refine((a) => new Set(a).size === a.length)
  .optional();
const formColumn = `coalesce((select a.value::text[] from product_attributes a
where a.org_id=p.org_id and a.product_id=p.id and a.attribute='khay_forms'), '{}'::text[]) khay_forms`;
async function saveForms(t: Tx, product: string, selected?: string[]) {
  if (selected !== undefined)
    await t.rows(
      `insert into product_attributes(org_id,product_id,attribute,value)
 values ($1,$2,'khay_forms',$3::text[]::text)
 on conflict (org_id,product_id,attribute) do update set value=excluded.value`,
      t.org,
      product,
      selected,
    );
}
const fields = {
  tax_rate: money.refine((x) => Number(x) <= 100).optional(),
  khay_forms: forms,
  sku: str,
  name: str,
  category_id: id,
  base_unit: str,
  medicine: z.boolean().default(false),
  barcode: str.optional(),
};
get(
  "products",
  "read",
  {
    barcode: str.optional(),
    q: str.optional(),
    category_id: id.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(30),
    offset: z.coerce.number().int().nonnegative().default(0),
  },
  (t, d) =>
    t.rows(
      `select p.*, ${formColumn} from products p where p.archived_at is null
       and ($1::uuid is null or p.category_id=$1) and ${productMatch}
       and ($5::text is null or exists(select from product_units u join product_barcodes b on b.unit_id=u.id where u.product_id=p.id and b.barcode=$5)) order by p.sku limit $3 offset $4`,
      d.category_id,
      d.q ?? "",
      d.limit,
      d.offset,
      d.barcode,
    ),
);
async function extras(t: Tx, product: string) {
  return {
    attributes: await t.rows(
      "select attribute,value from product_attributes where product_id=$1 and attribute not in ('khay_forms','image_front','image_back','image_side')",
      product,
    ),
    images: await t.rows(
      "select i.id,i.uri,a.attribute side from product_images i left join product_attributes a on a.product_id=i.product_id and a.value=i.id::text and a.attribute in ('image_front','image_back','image_side') where i.product_id=$1 order by i.created_at desc limit 12",
      product,
    ),
  };
}
get("products/detail", "read", { id }, async (t, d) => ({
  ...(await extras(t, d.id)),
  product: await t.one(
    `select p.*, ${formColumn} from products p where p.id=$1`,
    d.id,
  ),
  units: await t.rows(
    "select u.*,b.barcode from product_units u left join product_barcodes b on b.unit_id=u.id where u.product_id=$1",
    d.id,
  ),
  medicine: await t.rows(
    "select * from medicine_details where product_id=$1",
    d.id,
  ),
}));
get("products/barcode", "read", { barcode: str }, (t, d) =>
  t.one(
    "select p.*,u.id unit_id,u.factor,u.unit from product_barcodes b join product_units u on u.id=b.unit_id join products p on p.id=u.product_id where b.barcode=$1 and p.archived_at is null",
    d.barcode,
  ),
);
get(
  "products/scan",
  "read",
  { barcode: str, type: barcodeType.default("manual") },
  async (t, d) => {
    if (!validBarcode(d.barcode, d.type)) fail("invalid_barcode", 400);
    const [product] = await t.rows(
      "select p.*,u.id unit_id,u.factor,u.unit from product_barcodes b join product_units u on u.id=b.unit_id join products p on p.id=u.product_id where b.barcode=$1 and p.archived_at is null",
      d.barcode,
    );
    if (!product) return { found: false, barcode: d.barcode };
    const canSeePrices = t.can("catalog") || t.can("pos");
    const stock = await t.rows(
      "select w.code warehouse,w.branch_id,v.warehouse_id,b.lot,v.expires_on,v.on_hand,v.available,v.recalled from stock_value v join warehouses w on w.id=v.warehouse_id join inventory_batches b on b.id=v.batch_id where v.product_id=$1 order by w.code,v.expires_on,v.batch_id limit 201",
      product.id,
    );
    return {
      found: true,
      barcode: d.barcode,
      product,
      ...(await extras(t, product.id)),
      units: await t.rows(
        "select u.*,b.barcode from product_units u left join product_barcodes b on b.unit_id=u.id where u.product_id=$1",
        product.id,
      ),
      prices_visible: canSeePrices,
      prices: canSeePrices
        ? await t.rows(
            "select distinct on(l.code,i.unit_id) l.code,i.unit_id,i.price from price_list_items i join price_lists l on l.id=i.list_id join product_units u on u.id=i.unit_id where u.product_id=$1 and i.starts_at<=now() and (i.ends_at is null or i.ends_at>now()) order by l.code,i.unit_id,i.starts_at desc",
            product.id,
          )
        : [],
      stock: stock.slice(0, 200),
      stock_truncated: stock.length > 200,
    };
  },
);
const metadata = z.strictObject({
  brand: str.optional(),
  manufacturer: str.optional(),
  country_of_origin: str.optional(),
  package_size: str.optional(),
  ingredients: z.string().trim().min(1).max(2000).optional(),
  usage: z.string().trim().min(1).max(2000).optional(),
  warnings: z.string().trim().min(1).max(2000).optional(),
});
const photo = z.strictObject({
  side: z.enum(["front", "back", "side"]),
  jpeg: z
    .string()
    .max(25000)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/)
    .refine((s) => {
      const b = Buffer.from(s, "base64");
      return (
        b.toString("base64") === s &&
        b.length >= 4 &&
        b[0] === 255 &&
        b[1] === 216 &&
        b.at(-2) === 255 &&
        b.at(-1) === 217
      );
    }),
});
post(
  "products/recognize",
  "catalog",
  { photos: z.array(photo).min(1).max(3) },
  async (_t, d) => recognizeLabels(d.photos.map((p) => p.jpeg)),
);
post(
  "products/scan-register",
  "catalog",
  {
    ...fields,
    barcode: str,
    type: barcodeType.default("manual"),
    metadata: metadata.optional(),
    photos: z
      .array(photo)
      .max(3)
      .refine((a) => new Set(a.map((p) => p.side)).size === a.length)
      .optional(),
  },
  async (t, { type, metadata, photos, ...data }) => {
    if (!validBarcode(data.barcode, type)) fail("invalid_barcode", 400);
    if (data.medicine) t.require("pharmacy");
    if (photos?.length) {
      const { ready } = await t.one(
        "select has_column_privilege(current_user,'pharma.product_images','org_id','INSERT') and has_column_privilege(current_user,'pharma.product_images','product_id','INSERT') and has_column_privilege(current_user,'pharma.product_images','uri','INSERT') ready",
      );
      if (!ready) fail("image_upload_not_ready", 503);
    }
    const product = await createProduct(t, data);
    for (const [attribute, value] of Object.entries(metadata ?? {}))
      if (value)
        await t.insert("product_attributes", {
          product_id: product.id,
          attribute,
          value,
        });
    for (const p of photos ?? []) {
      const image = await t.insert("product_images", {
        product_id: product.id,
        uri: "data:image/jpeg;base64," + p.jpeg,
      });
      await t.insert("product_attributes", {
        product_id: product.id,
        attribute: "image_" + p.side,
        value: image.id,
      });
    }
    await t.audit("scan_register", "products", product.id);
    return product;
  },
);
async function createProduct(
  t: Tx,
  { barcode, khay_forms, ...data }: z.output<z.ZodObject<typeof fields>>,
) {
  const product = await t.insert("products", data);
  await saveForms(t, product.id, khay_forms);
  const unit = await t.insert("product_units", {
    product_id: product.id,
    unit: data.base_unit,
    factor: "1",
  });
  if (barcode)
    await t.insert("product_barcodes", { unit_id: unit.id, barcode });
  return {
    ...product,
    id: product.id,
    khay_forms: khay_forms ?? [],
    unit_id: unit.id,
  };
}
post("products", "catalog", fields, createProduct);
post(
  "products/import",
  "catalog",
  { items: z.array(z.strictObject(fields)).min(1).max(500) },
  async (t, d) => {
    for (const item of d.items) await createProduct(t, item);
    return { imported: d.items.length };
  },
);
route(
  "patch",
  "products",
  "catalog",
  {
    id,
    name: str,
    category_id: id,
    tax_rate: fields.tax_rate,
    khay_forms: forms,
  },
  async (t, d) => {
    await t.one(
      "update products set name=$2,category_id=$3,tax_rate=coalesce($4,tax_rate) where id=$1 and archived_at is null returning *",
      d.id,
      d.name,
      d.category_id,
      d.tax_rate,
    );
    await saveForms(t, d.id, d.khay_forms);
    return t.one(
      `select p.*, ${formColumn} from products p where p.id=$1`,
      d.id,
    );
  },
);
route("delete", "products", "catalog", { id }, (t, d) =>
  t.one("update products set archived_at=now() where id=$1 returning id", d.id),
);
post(
  "products/validate-import",
  "catalog",
  { items: z.array(z.strictObject(fields)).min(1).max(500) },
  async (t, d) => {
    const skus = new Set(),
      codes = new Set(),
      errors: number[] = [];
    for (const [i, r] of d.items.entries()) {
      if (
        skus.has(r.sku) ||
        codes.has(r.barcode) ||
        (
          await t.rows(
            "select 1 where exists(select from products where sku=$1) or exists(select from product_barcodes where barcode=$2) or not exists(select from product_categories where id=$3)",
            r.sku,
            r.barcode,
            r.category_id,
          )
        ).length
      )
        errors.push(i);
      skus.add(r.sku);
      if (r.barcode) codes.add(r.barcode);
    }
    return { valid: !errors.length, errors };
  },
);
resource("categories", "product_categories", "catalog", { name: str });
resource("units", "product_units", "catalog", {
  product_id: id,
  unit: str,
  factor: qty,
});
resource("barcodes", "product_barcodes", "catalog", {
  unit_id: id,
  barcode: str,
});
resource("price-lists", "price_lists", "catalog", { code: str });
resource("prices", "price_list_items", "catalog", {
  list_id: id,
  unit_id: id,
  price: money,
  starts_at: z.iso.datetime(),
  ends_at: z.iso.datetime().optional(),
});
resource("medicine/classes", "medicine_regulatory_classes", "pharmacy", {
  code: str,
  controlled: z.boolean(),
});
resource("medicine/rules", "restricted_sale_rules", "pharmacy", {
  class_id: id,
  approval: z.boolean(),
  prescription: z.boolean(),
});
resource("medicine/forms", "dosage_forms", "pharmacy", { name: str });
resource("medicine/ingredients", "active_ingredients", "pharmacy", {
  name: str,
});
resource("medicine/composition", "product_active_ingredients", "pharmacy", {
  medicine_id: id,
  ingredient_id: id,
  strength: qty,
  unit: str,
});
resource(
  "medicine/registrations",
  "medicine_registration_details",
  "pharmacy",
  { medicine_id: id, number: str },
);
post(
  "medicine",
  "pharmacy",
  { product_id: id, class_id: id, form_id: id },
  async (t, d) => {
    await t.one(
      "select id from products where id=$1 and medicine",
      d.product_id,
    );
    return t.insert("medicine_details", d);
  },
);
get("medicine", "read", {}, (t) => t.rows("select * from medicine_details"));
get("medicine/sales", "pharmacy", page, (t, d) =>
  list(
    t,
    "select * from medicine_sale_records where branch_id=$1",
    d,
    "r.created_at desc,r.sale_id,r.batch_id",
    [t.branch],
  ),
);
export async function priced(t: Tx, unit: string, bulk: boolean) {
  const [row] = await t.rows(
    `select u.*,p.medicine,i.price from product_units u join products p on p.id=u.product_id join price_list_items i on i.unit_id=u.id join price_lists l on l.id=i.list_id where u.id=$1 and l.code=$2 and i.starts_at<=now() and (i.ends_at is null or i.ends_at>now()) and p.archived_at is null order by i.starts_at desc limit 1`,
    unit,
    bulk ? "Wholesale" : "Retail",
  );
  return row ?? fail("price_missing");
}
