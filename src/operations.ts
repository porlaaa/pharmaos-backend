import { z } from "zod";
import Decimal from "decimal.js";
import {
  post,
  get,
  list,
  page,
  id,
  qty,
  str,
  money,
  date,
  fail,
  uid,
} from "./core";
import { drawer } from "./payments";
import { allocate } from "./stock";
for (const stock of [true, false]) {
  const scope = stock ? "inventory" : "purchase",
    path = stock ? "inventory/requests" : "purchases/requests";
  const table = stock ? "stock_requests" : "purchase_requests",
    decisions = stock ? "stock_decisions" : "purchase_decisions";
  get(path, scope, page, (t, d) =>
    list(
      t,
      `select r.*,x.employee_id approved_by,x.reason decision,x.${stock ? "transfer_id" : "purchase_id"} document_id from ${table} r left join ${decisions} x on x.request_id=r.id`,
      d,
    ),
  );
  post(
    path,
    scope,
    {
      warehouse_id: id,
      quantity: qty,
      reason: str,
      ...(stock ? { product_id: id } : { unit_id: id }),
    },
    async (t, d) => {
      await t.one(
        "select id from warehouses where id=$1 and (branch_id=$2 or (central and $3))",
        d.warehouse_id,
        t.branch,
        !stock,
      );
      return t.insert(table, { ...d, employee_id: t.employee });
    },
  );
  post(path + "/reject", scope, { id, reason: str }, async (t, d) => {
    t.require("approve");
    await t.one("select id from " + table + " where id=$1 for update", d.id);
    return t.insert(decisions, {
      request_id: d.id,
      reason: d.reason,
      employee_id: t.employee,
    });
  });
}
post("inventory/request-transfer", "inventory", { id }, async (t, d) => {
  t.require("central");
  t.require("transfer");
  t.require("approve");
  const r = await t.one(
    "select * from stock_requests where id=$1 for update",
    d.id,
  );
  const w = await t.one(
    "select id from warehouses where central and id<>$1",
    r.warehouse_id,
  );
  const lots = await allocate(t, w.id, r.product_id, new Decimal(r.quantity));
  const h = await t.insert("stock_transfers", {
    number: uid(),
    source_id: w.id,
    destination_id: r.warehouse_id,
  });
  const i = await t.insert("stock_transfer_items", {
    transfer_id: h.id,
    product_id: r.product_id,
    quantity: r.quantity,
  });
  for (const l of lots)
    await t.insert("stock_transfer_batch_allocations", {
      ...l,
      product_id: r.product_id,
      item_id: i.id,
    });
  await t.insert("stock_decisions", {
    request_id: d.id,
    employee_id: t.employee,
    transfer_id: h.id,
    reason: "สร้างใบโอน",
  });
  return h;
});
post(
  "purchases/request-order",
  "purchase",
  { id, supplier_id: id, unit_price: money },
  async (t, d) => {
    t.require("approve");
    const r = await t.one(
      "select r.*,u.factor,u.product_id from purchase_requests r join product_units u on u.id=r.unit_id where r.id=$1 for update of r",
      d.id,
    );
    if (new Decimal(r.factor).times(r.quantity).dp() > 6)
      fail("unit_precision");
    const h = await t.insert("purchase_orders", {
      supplier_id: d.supplier_id,
      warehouse_id: r.warehouse_id,
      number: uid(),
      total: new Decimal(r.quantity).mul(d.unit_price).toFixed(2),
    });
    await t.insert("purchase_order_items", {
      purchase_id: h.id,
      unit_id: r.unit_id,
      quantity: r.quantity,
      factor: r.factor,
      product_id: r.product_id,
      unit_price: d.unit_price,
    });
    await t.insert("purchase_decisions", {
      request_id: d.id,
      purchase_id: h.id,
      employee_id: t.employee,
      reason: "สร้างใบสั่งซื้อ",
    });
    return h;
  },
);
get("payables", "finance", page, (t, d) =>
  list(
    t,
    `select i.*,s.name,i.total-coalesce((select sum(amount) from supplier_credits c where c.invoice_id=i.id),0)-coalesce((select sum(amount) from supplier_payments p where p.invoice_id=i.id),0) outstanding,current_date-i.due_on overdue_days from supplier_invoices i join suppliers s on s.id=i.supplier_id`,
    d,
  ),
);
post(
  "payables",
  "finance",
  {
    purchase_id: id,
    number: str,
    total: money,
    due_on: date,
    tax: money.optional(),
  },
  async (t, d) => {
    const po = await t.one(
      "select * from purchase_orders where id=$1 and status='posted' for update",
      d.purchase_id,
    );
    const billed = await t.one(
      "select coalesce(sum(total-coalesce((select sum(amount) from supplier_credits c where c.invoice_id=i.id),0)),0) n from supplier_invoices i where purchase_id=$1",
      po.id,
    );
    const received = await t.one(
      `select round(coalesce(sum((r.quantity-coalesce((select sum(quantity) from supplier_return_items where received_id=r.id),0))*r.cost),0),2) n from goods_receipt_items r where r.purchase_id=$1`,
      po.id,
    );
    if (
      !new Decimal(d.total).gt(0) ||
      new Decimal(billed.n).add(d.total).gt(Decimal.min(po.total, received.n))
    )
      fail("invoice_exceeds_received");
    return t.insert("supplier_invoices", { ...d, supplier_id: po.supplier_id });
  },
);
get("payables/credits", "finance", page, (t, d) =>
  list(t, "select * from supplier_credits", d),
);
get("payables/payments", "finance", page, (t, d) =>
  list(t, "select * from supplier_payments", d),
);
post(
  "payables/payments",
  "finance",
  { invoice_id: id, amount: money, reference: str },
  async (t, d) => {
    const i = await t.one(
      "select * from supplier_invoices where id=$1 for update",
      d.invoice_id,
    );
    const paid = await t.one(
      "select coalesce(sum(amount),0)+(select coalesce(sum(amount),0) from supplier_credits where invoice_id=$1) n from supplier_payments where invoice_id=$1",
      i.id,
    );
    if (new Decimal(paid.n).add(d.amount).gt(i.total)) fail("overpayment");
    return t.insert("supplier_payments", { ...d, employee_id: t.employee });
  },
);
get("finance/entries", "finance", page, (t, d) =>
  list(t, "select * from operating_entries", d),
);
post(
  "finance/entries",
  "finance",
  {
    kind: z.enum(["income", "expense"]),
    amount: money,
    category: str,
    reason: str,
    session_id: id.optional(),
  },
  async (t, d) => {
    const { session_id, ...fields } = d;
    const e = await t.insert("operating_entries", {
      ...fields,
      employee_id: t.employee,
      branch_id: t.branch,
    });
    if (session_id) {
      await drawer(t, session_id);
      await t.insert("cash_movements", {
        session_id,
        amount: d.kind === "income" ? d.amount : "-" + d.amount,
        reason: d.reason + " " + e.id,
      });
    }
    return e;
  },
);
get("wholesale/picking", "wholesale", page, (t, d) =>
  list(
    t,
    `select i.id,i.created_at,s.number,p.name,u.unit,i.quantity,i.quantity-coalesce((select sum(quantity) from deliveries where item_id=i.id),0) remaining from sale_items i join sales s on s.id=i.sale_id join products p on p.id=i.product_id join product_units u on u.id=i.unit_id where s.wholesale_id is not null and s.status='posted' and not exists(select from sales_return_items r join sale_item_batch_allocations a on a.id=r.allocation_id where a.item_id=i.id)`,
    d,
  ),
);
post(
  "wholesale/deliveries",
  "wholesale",
  { item_id: id, quantity: qty, reference: str },
  async (t, d) => {
    const item = await t.one(
      "select i.* from sale_items i join sales s on s.id=i.sale_id where i.id=$1 and s.wholesale_id is not null and s.status='posted' for update of s",
      d.item_id,
    );
    const x = await t.one(
      "select coalesce(sum(quantity),0) sent,exists(select from sales_return_items r join sale_item_batch_allocations a on a.id=r.allocation_id where a.item_id=$1) returned from deliveries where item_id=$1",
      item.id,
    );
    if (x.returned || new Decimal(x.sent).add(d.quantity).gt(item.quantity))
      fail("over_delivery");
    return t.insert("deliveries", { ...d, employee_id: t.employee });
  },
);
get("wholesale/deliveries", "wholesale", page, (t, d) =>
  list(t, "select * from deliveries", d),
);
