import { page, list } from "./core";
import { get, post, route, id, str, fail } from "./core";
import { z } from "zod";
import { productMatch } from "./catalog";
get("workspace/units", "read", {}, (t) =>
  t.rows(
    "select u.id,u.product_id,u.unit,u.factor,p.name from product_units u join products p on p.id=u.product_id where p.archived_at is null order by p.sku,u.factor",
  ),
);
get("workspace", "read", {}, async (t) => ({
  employee: await t.one(
    "select name,staff_no from employees where id=$1",
    t.employee,
  ),
  organization: await t.one(
    "select name,code from organizations where id=$1",
    t.org,
  ),
  warehouses: await t.rows(
    "select id,code,branch_id from warehouses where branch_id=$1 order by code",
    t.branch,
  ),
  categories: await t.rows(
    "select id,name from product_categories order by name",
  ),
  count: (
    await t.one("select count(*) n from products where archived_at is null")
  ).n,
}));
get(
  "pos/catalog",
  "pos",
  {
    warehouse_id: id,
    q: z.string().max(160).default(""),
    barcode: str.optional(),
  },
  async (t, d) => {
    await t.one(
      "select id from warehouses where id=$1 and branch_id=$2",
      d.warehouse_id,
      t.branch,
    );
    return t.rows(
      `with selection as (
 select p.id,p.name,p.sku,p.medicine,p.category_id from products p
 where p.archived_at is null and ${productMatch}
 and ($3::text is null or exists(select from product_units u join product_barcodes c on c.unit_id=u.id where u.product_id=p.id and c.barcode=$3))
 order by exists(select from stock_value v where v.product_id=p.id and v.warehouse_id=$1 and v.available>0) desc,sku limit 60)
 select p.*,u.id unit_id,u.unit,u.factor,coalesce((select sum(available) from stock_value where warehouse_id=$1 and product_id=p.id),0) available,
 (select json_object_agg(code,price::text) from (select distinct on(l.code) l.code,i.price from price_list_items i join price_lists l on l.id=i.list_id where i.unit_id=u.id and starts_at<=now() and (ends_at is null or ends_at>now()) order by l.code,starts_at desc) prices) prices,
 exists(select from product_barcodes c where c.unit_id=u.id and c.barcode=$3) matched
 from selection p join product_units u on u.product_id=p.id order by available desc,p.sku,u.factor`,
      d.warehouse_id,
      d.q,
      d.barcode,
    );
  },
);
get("pos/buyers", "pos", {}, (t) =>
  t.rows(
    "select id,name,code from customers where archived_at is null order by name",
  ),
);
get("cash/sessions", "pos", {}, (t) =>
  t.rows(
    "select s.*,r.code,s.opening+coalesce((select sum(m.amount) from cash_movements m where m.session_id=s.id),0) expected from cash_sessions s join cash_registers r on r.id=s.register_id where s.employee_id=$1 and s.closed_at is null",
    t.employee,
  ),
);
get("purchases/lines", "purchase", { purchase_id: id }, (t, d) =>
  t.rows(
    `select l.*,p.name,l.quantity*l.factor-coalesce((select sum(quantity) from goods_receipt_items where line_id=l.id),0) remaining from purchase_order_items l join products p on p.id=l.product_id where purchase_id=$1`,
    d.purchase_id,
  ),
);
get("purchases/receipts", "purchase", page, (t, d) =>
  list(t, "select * from goods_receipt_items", d),
);
route("patch", "suppliers", "purchase", { id, name: str, code: str }, (t, d) =>
  t.one(
    "update suppliers set name=$2,code=$3 where id=$1 returning *",
    d.id,
    d.name,
    d.code,
  ),
);
get("admin/branches", "admin", {}, async (t) => {
  await t.rows("select set_config('app.all_branches','on',true)");
  return t.rows("select * from branches order by code");
});
post("admin/branches", "admin", { code: str, name: str }, async (t, d) => {
  await t.rows("select set_config('app.all_branches','on',true)");
  const b = await t.insert("branches", d);
  await t.insert("employee_branch_assignments", {
    employee_id: t.employee,
    branch_id: b.id,
  });
  return b;
});
get("admin/settings", "admin", {}, (t) =>
  t.rows(
    "select setting_key,settings from system_settings where setting_key='ui.expiry'",
  ),
);
post(
  "admin/settings",
  "admin",
  { days: z.number().int().min(1).max(365) },
  (t, d) =>
    t.one(
      "insert into system_settings(org_id,setting_key,settings) values($1,'ui.expiry',$2) on conflict(org_id,setting_key) do update set settings=excluded.settings returning settings",
      t.org,
      d,
    ),
);
get("alerts", "inventory", {}, async (t) => {
  const days = Number(
    (
      await t.one(
        "select coalesce((select (settings->>'days')::int from system_settings where setting_key='ui.expiry'),90) days",
      )
    ).days,
  );
  return {
    days,
    expiry: await t.rows(
      "select v.*,p.name from stock_value v join products p on p.id=v.product_id where expires_on<=current_date+$1::int and on_hand>0 order by expires_on",
      days,
    ),
    low: await t.rows(
      "select r.*,p.name from reorder_alerts r join products p on p.id=r.product_id",
    ),
  };
});
post("pos/expire", "pos", {}, (t) =>
  t.rows(
    "update sales set status='cancelled' where status='suspended' and created_at<now()-interval '24 hours' and not exists(select from api_qr where sale_id=sales.id) returning id",
  ),
);
export interface QrProvider {
  check(reference: string): Promise<"pending" | "confirmed" | "failed">;
}
export const pendingProvider: QrProvider = {
  async check() {
    return "pending";
  },
};
get("pos/qr-status", "pos", { sale_id: id }, async (t, d) => {
  const qr = await t.one(
    "select q.reference from api_qr q join sales s on s.id=q.sale_id where s.id=$1",
    d.sale_id,
  );
  if (!qr.reference) fail("reference_missing");
  return { status: await pendingProvider.check(qr.reference), verified: false };
});
