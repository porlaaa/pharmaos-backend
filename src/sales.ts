import { page, list } from "./core";
import { z } from "zod";
import Decimal from "decimal.js";
import {
  get,
  post,
  resource,
  id,
  str,
  money,
  qty,
  uid,
  fail,
  Tx,
} from "./core";
import { allocate } from "./stock";
import { payment } from "./payments";
import "./returns";
import { priced } from "./catalog";

const cart = {
  expected_total: money.optional(),
  warehouse_id: id,
  customer_id: id.optional(),
  items: z
    .array(
      z.strictObject({
        unit_id: id,
        quantity: qty,
        discount: money.default("0"),
      }),
    )
    .min(1)
    .max(60),
};
type Cart = z.output<z.ZodObject<typeof cart>>;
export function lineTotal(q: string, p: string, d: string) {
  return new Decimal(q).times(p).toDP(2).minus(d);
}
export function inclusiveTax(net: Decimal, rate?: string) {
  return rate
    ? net.mul(rate).div(new Decimal(100).plus(rate)).toFixed(2)
    : "0.00";
}
async function quote(t: Tx, d: Cart, bulk: boolean) {
  await t.one(
    "select id from warehouses where id=$1 and branch_id=$2",
    d.warehouse_id,
    t.branch,
  );
  const items = [],
    remaining = new Map<string, Decimal>();
  let total = new Decimal(0);
  for (const i of d.items) {
    const u = await priced(t, i.unit_id, bulk);
    if (new Decimal(i.discount).gt(0)) {
      t.require("discount");
      if (bulk) fail("use_wholesale_price");
    }
    const net = lineTotal(i.quantity, u.price, i.discount);
    if (!net.gt(0)) fail("invalid_discount");
    const base = new Decimal(i.quantity).mul(u.factor);
    if (base.dp() > 6) fail("unit_precision");
    if (!remaining.has(u.product_id)) {
      const a = await t.one(
        "select coalesce(sum(available),0) n from stock_value where product_id=$1 and warehouse_id=$2",
        u.product_id,
        d.warehouse_id,
      );
      remaining.set(u.product_id, new Decimal(a.n));
    }
    const left = remaining.get(u.product_id)!.minus(base);
    if (left.isNegative()) fail("insufficient_stock");
    remaining.set(u.product_id, left);
    items.push({
      ...i,
      unit_price: u.price,
      factor: u.factor,
      product_id: u.product_id,
    });
    total = total.plus(net);
  }
  return { items, total: total.toFixed(2) };
}
async function draft(t: Tx, d: Cart, bulk = false) {
  const q = await quote(t, d, bulk);
  if (d.expected_total && !new Decimal(d.expected_total).eq(q.total))
    fail("price_changed");
  let order;
  if (bulk) {
    order = await t.insert("wholesale_orders", {
      number: uid(),
      branch_id: t.branch,
      customer_id: d.customer_id,
      status: "pending",
      total: q.total,
    });
    for (const i of q.items)
      await t.insert("wholesale_order_items", {
        order_id: order.id,
        unit_id: i.unit_id,
        quantity: i.quantity,
        unit_price: i.unit_price,
      });
  }
  const sale = await t.insert("sales", {
    warehouse_id: d.warehouse_id,
    customer_id: d.customer_id,
    branch_id: t.branch,
    number: uid(),
    wholesale_id: order?.id,
    total: q.total,
    status: "suspended",
  });
  const items = [];
  for (const i of q.items)
    items.push(await t.insert("sale_items", { sale_id: sale.id, ...i }));
  await t.insert("api_cashiers", { sale_id: sale.id, employee_id: t.employee });
  return { ...sale, id: sale.id, items };
}
async function checkout(t: Tx, key: string, credit: boolean, session?: string) {
  const s = await t.one(
    "select * from sales where id=$1 and status='suspended' and branch_id=$2 for update",
    key,
    t.branch,
  );
  if (
    s.status === "suspended" &&
    (
      await t.rows(
        "select 1 from sales where id=$1 and created_at<=now()-interval '24 hours'",
        s.id,
      )
    ).length
  )
    fail("suspension_expired");
  if (s.wholesale_id) t.require("wholesale");
  if (credit) {
    if (!s.wholesale_id) fail("wholesale_only");
    await t.one(
      "select id from customers where id=$1 for update",
      s.customer_id,
    );
    if (
      (
        await t.rows(
          "select 1 from accounts_receivable a join invoices i on i.sale_id=a.id where a.customer_id=$1 and a.outstanding>0 and i.due_on<current_date",
          s.customer_id,
        )
      ).length
    )
      fail("credit_overdue");
    const c = await t.one(
      "select amount,pharma.credit_used($1) used from customer_credit_limits where customer_id=$1",
      s.customer_id,
    );
    if (new Decimal(c.used).add(s.total).gt(c.amount)) fail("credit_limit");
  }
  if ((await t.rows("select 1 from api_qr where sale_id=$1", key)).length)
    fail("qr_unconfirmed");
  const sale = await t.one(
    "update sales set status='posted' where id=$1 returning *",
    key,
  );
  const items = await t.rows(
    "select i.*,p.name,p.tax_rate,u.unit from sale_items i join products p on p.id=i.product_id join product_units u on u.id=i.unit_id where i.sale_id=$1 order by i.product_id,i.id",
    key,
  );
  for (const i of items) {
    await t.one(
      "select id from products where id=$1 and archived_at is null",
      i.product_id,
    );
    const lots = await allocate(
      t,
      s.warehouse_id,
      i.product_id,
      new Decimal(i.quantity).mul(i.factor),
    );
    const allocations = [];
    for (const l of lots) {
      const a = await t.insert("sale_item_batch_allocations", {
        ...l,
        item_id: i.id,
        product_id: i.product_id,
      });
      allocations.push(a);
    }
    for (const l of allocations) {
      await t.move(
        "sale",
        "allocation",
        l.id,
        s.warehouse_id,
        l.batch_id,
        l.quantity,
      );
    }
  }
  await t.one(
    "update api_cashiers set employee_id=$1 where sale_id=$2 returning sale_id",
    t.employee,
    key,
  );
  if (s.wholesale_id)
    await t.one(
      "update wholesale_orders set status='posted' where id=$1 returning id",
      s.wholesale_id,
    );
  const due = credit
    ? await t.one(
        "select current_date+credit_days::int due_on from customers where id=$1",
        s.customer_id,
      )
    : undefined;
  const invoice = await t.insert("invoices", {
    due_on: due?.due_on,
    number: uid(),
    sale_id: key,
    total: s.total,
  });
  for (const i of items)
    await t.insert("invoice_items", {
      invoice_id: invoice.id,
      item_id: i.id,
      description: i.name,
      unit: i.unit,
      quantity: i.quantity,
      unit_price: i.unit_price,
      discount: i.discount,
      tax_rate: i.tax_rate,
      tax: inclusiveTax(
        lineTotal(i.quantity, i.unit_price, i.discount),
        i.tax_rate,
      ),
    });
  const paid = credit ? {} : await payment(t, s, s.total, session);
  return { ...sale, items, invoice_id: invoice.id, ...paid };
}
post(
  "pos/validate",
  "pos",
  { ...cart, wholesale: z.boolean().optional() },
  (t, d) => {
    if (d.wholesale) t.require("wholesale");
    return quote(t, d, !!d.wholesale);
  },
);
post("pos/suspend", "pos", cart, (t, d) => draft(t, d));
post("pos/sales", "pos", { ...cart, session_id: id.optional() }, async (t, d) =>
  checkout(t, (await draft(t, d)).id, false, d.session_id),
);
post(
  "pos/checkout",
  "pos",
  {
    sale_id: id,
    credit: z.boolean().default(false),
    session_id: id.optional(),
  },
  (t, d) => checkout(t, d.sale_id, d.credit, d.session_id),
);
get(
  "pos/sales",
  "pos",
  { ...page, status: z.enum(["suspended", "posted"]).optional() },
  (t, d) =>
    list(
      t,
      "select * from sales where ($1::text='' or status=$1)",
      d,
      "coalesce(r.posted_at,r.created_at) desc,r.id",
      [d.status ?? ""],
    ),
);
get("pos/receipt", "pos", { sale_id: id }, async (t, d) => ({
  sale: await t.one(
    "select s.*,exists(select from api_qr where sale_id=s.id) qr_pending from sales s where id=$1",
    d.sale_id,
  ),
  allocations: await t.rows(
    "select i.id item_id,b.lot,b.expires_on,a.quantity from sale_items i join sale_item_batch_allocations a on a.item_id=i.id join inventory_batches b on b.id=a.batch_id where i.sale_id=$1",
    d.sale_id,
  ),
  items: await t.rows(
    "select i.*,coalesce(v.description,p.name) name,v.unit,v.tax,v.tax_rate,exists(select from sales_return_items r join sale_item_batch_allocations a on a.id=r.allocation_id where a.item_id=i.id) returned from sale_items i join products p on p.id=i.product_id left join invoice_items v on v.item_id=i.id where sale_id=$1",
    d.sale_id,
  ),
  invoice: (
    await t.rows(
      "select id,number,total from invoices where sale_id=$1",
      d.sale_id,
    )
  )[0],
  receipts: await t.rows(
    "select r.*,a.amount from receipts r join payment_allocations a on a.payment_id=r.payment_id where sale_id=$1",
    d.sale_id,
  ),
}));
post("pos/qr", "pos", { sale_id: id, reference: str }, async (t, d) => {
  await t.one(
    "select id from sales where id=$1 and status='suspended' for update",
    d.sale_id,
  );
  await t.insert("api_qr", d);
  return { status: "pending", verified: false };
});
post(
  "medicine/approve",
  "pharmacy",
  { item_id: id, prescription_ref: str.optional() },
  async (t, d) => {
    await t.one(
      "select id from employees where id=$1 and pharmacist and license_ref is not null",
      t.employee,
    );
    await t.one(
      "select s.id from sale_items i join sales s on i.sale_id=s.id where i.id=$1 and s.status='suspended' for update of s",
      d.item_id,
    );
    if (d.prescription_ref)
      await t.insert("prescription_references", {
        item_id: d.item_id,
        external_ref: d.prescription_ref,
      });
    return t.insert("pharmacist_approvals", {
      item_id: d.item_id,
      employee_id: t.employee,
    });
  },
);
resource("customers", "customers", "customers", {
  credit_days: z.coerce.number().int().min(0).max(365).optional(),
  name: str,
  code: str,
  group_id: id.optional(),
});
resource("customer-groups", "customer_groups", "customers", { name: str });
resource("credit-limits", "customer_credit_limits", "credit", {
  customer_id: id,
  amount: money,
});
post("wholesale/orders", "wholesale", { ...cart, customer_id: id }, (t, d) =>
  draft(t, d, true),
);
get("wholesale/orders", "wholesale", page, (t, d) =>
  list(t, "select * from wholesale_orders", d),
);
get("invoices", "pos", page, (t, d) => list(t, "select * from invoices", d));
get("credit-notes", "returns", page, (t, d) =>
  list(t, "select * from credit_notes", d),
);
