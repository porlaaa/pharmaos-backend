import { page, list } from "./core";
import { z } from "zod";
import Decimal from "decimal.js";
import {
  post,
  get,
  resource,
  id,
  str,
  date,
  qty,
  money,
  uid,
  fail,
} from "./core";
resource("suppliers", "suppliers", "purchase", { code: str, name: str });
resource("supplier-products", "supplier_products", "purchase", {
  supplier_id: id,
  unit_id: id,
  cost: money,
});
get("purchases", "purchase", page, (t, d) =>
  list(t, "select * from purchase_orders", d),
);
post(
  "purchases",
  "purchase",
  {
    warehouse_id: id,
    supplier_id: id,
    items: z
      .array(z.strictObject({ unit_id: id, quantity: qty, unit_price: money }))
      .min(1)
      .max(100),
  },
  async (t, d) => {
    const total = Decimal.sum(
      ...d.items.map((i) =>
        new Decimal(i.quantity).times(i.unit_price).toDP(2),
      ),
    ).toFixed(2);
    const h = await t.insert("purchase_orders", {
      warehouse_id: d.warehouse_id,
      supplier_id: d.supplier_id,
      number: uid(),
      total,
    });
    const items = [];
    for (const item of d.items) {
      const { product_id, factor } = await t.one(
        "select * from product_units where id=$1",
        item.unit_id,
      );
      if (new Decimal(item.quantity).mul(factor).dp() > 6)
        fail("unit_precision");
      items.push(
        await t.insert("purchase_order_items", {
          purchase_id: h.id,
          ...item,
          product_id,
          factor,
        }),
      );
    }
    return { ...h, items };
  },
);
post("purchases/approve", "approve", { id }, (t, d) =>
  t.one(
    "update purchase_orders set status='posted' where id=$1 and status='draft' returning *",
    d.id,
  ),
);
post(
  "purchases/receive",
  "purchase",
  {
    barcode: str.optional(),
    line_id: id,
    quantity: qty,
    lot: str,
    expires_on: date,
  },
  async (t, d) => {
    const line = await t.one(
      `select i.*,p.warehouse_id from purchase_order_items i join purchase_orders p on p.id=i.purchase_id where i.id=$1 and p.status='posted' for update of p`,
      d.line_id,
    );
    if (d.barcode)
      await t.one(
        "select 1 from product_barcodes b join product_units u on b.unit_id=u.id where b.barcode=$1 and u.product_id=$2",
        d.barcode,
        line.product_id,
      );
    const { received } = await t.one(
      "select coalesce(sum(quantity),0) received from goods_receipt_items where line_id=$1",
      line.id,
    );
    const q = new Decimal(d.quantity);
    if (q.add(received).gt(new Decimal(line.quantity).mul(line.factor)))
      fail("over_receipt");
    const cost = new Decimal(line.unit_price).div(line.factor).toFixed(14);
    const w = line.warehouse_id;
    const [existing] = await t.rows(
      "select * from inventory_batches where product_id=$1 and lot=$2 for update",
      line.product_id,
      d.lot,
    );
    const batch =
      existing ??
      (await t.insert("inventory_batches", {
        product_id: line.product_id,
        lot: d.lot,
        expires_on: d.expires_on,
        cost,
      }));
    if (
      !new Decimal(batch.cost).eq(cost) ||
      batch.expires_on !== d.expires_on ||
      batch.recalled
    )
      fail("lot_conflict");
    const h = await t.insert("goods_receipts", {
      number: uid(),
      purchase_id: line.purchase_id,
      warehouse_id: w,
    });
    const r = await t.insert("goods_receipt_items", {
      receipt_id: h.id,
      line_id: line.id,
      purchase_id: line.purchase_id,
      warehouse_id: w,
      product_id: line.product_id,
      batch_id: batch.id,
      quantity: d.quantity,
      cost,
    });
    await t.move("receive", "received", r.id, w, batch.id, d.quantity);
    return r;
  },
);
post(
  "purchases/return",
  "purchase",
  {
    received_id: id,
    quantity: qty,
    invoice_number: str.optional(),
    reference: str.optional(),
  },
  async (t, d) => {
    const r = await t.one(
      "select r.*,p.supplier_id from goods_receipt_items r join purchase_orders p on p.id=r.purchase_id where r.id=$1 for update of r,p",
      d.received_id,
    );
    const billed = (
      await t.rows(
        "select 1 from supplier_invoices where purchase_id=$1",
        r.purchase_id,
      )
    ).length;
    if (billed) {
      if (!d.invoice_number || !d.reference) fail("supplier_credit_required");
      t.require("finance");
    }
    const { used } = await t.one(
      "select coalesce(sum(quantity),0) used from supplier_return_items where received_id=$1",
      d.received_id,
    );
    if (new Decimal(used).add(d.quantity).gt(r.quantity)) fail("excess_return");
    const h = await t.insert("supplier_returns", {
      number: uid(),
      supplier_id: r.supplier_id,
      warehouse_id: r.warehouse_id,
      status: "posted",
    });
    const i = await t.insert("supplier_return_items", {
      claim_id: h.id,
      received_id: d.received_id,
      quantity: d.quantity,
    });
    if (billed) {
      const invoice = await t.one(
        "select * from supplier_invoices where purchase_id=$1 and number=$2 for update",
        r.purchase_id,
        d.invoice_number,
      );
      const credits = await t.one(
        "select coalesce(sum(amount),0) n from supplier_credits where invoice_id=$1",
        invoice.id,
      );
      const amount = new Decimal(used)
        .plus(d.quantity)
        .mul(r.cost)
        .toDP(2)
        .minus(new Decimal(used).mul(r.cost).toDP(2));
      if (!amount.gt(0) || amount.add(credits.n).gt(invoice.total))
        fail("invalid_credit");
      await t.insert("supplier_credits", {
        invoice_id: invoice.id,
        returned_id: i.id,
        employee_id: t.employee,
        amount: amount.toFixed(2),
        reference: d.reference,
      });
    }
    return t.move(
      "vendor_return",
      "vendor",
      i.id,
      r.warehouse_id,
      r.batch_id,
      i.quantity,
    );
  },
);
