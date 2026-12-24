import Decimal from "decimal.js";
import { z } from "zod";
import { post, id, uid, fail, str } from "./core";
import { drawer } from "./payments";
post(
  "pos/returns",
  "returns",
  {
    sale_id: id,
    reason: str.optional(),
    item_ids: z.array(id).min(1).optional(),
    session_id: id.optional(),
  },
  async (t, d) => {
    const s = await t.one(
      "select * from sales where id=$1 and status='posted' for update",
      d.sale_id,
    );
    if (s.wholesale_id) t.require("wholesale");
    const lines = await t.rows(
      "select i.id,round(i.quantity*i.unit_price,2)-i.discount net from sale_items i where i.sale_id=$1 and ($2::uuid[] is null or i.id=any($2)) and not exists(select from sales_return_items r join sale_item_batch_allocations a on a.id=r.allocation_id where a.item_id=i.id)",
      s.id,
      d.item_ids,
    );
    if (!lines.length || (d.item_ids && lines.length !== d.item_ids.length))
      fail("already_returned");
    const total = Decimal.sum(...lines.map((x) => x.net)).toFixed(2);
    const ar = await t.one(
      "select outstanding from accounts_receivable where id=$1",
      s.id,
    );
    let due = Decimal.max(0, new Decimal(total).minus(ar.outstanding));
    const h = await t.insert("sales_returns", {
      sale_id: s.id,
      reason: d.reason,
      number: uid(),
      total,
    });
    const rows = await t.rows(
      `select a.*,i.quantity*i.factor base,round(i.quantity*i.unit_price,2)-i.discount net,p.medicine,b.cost from sale_item_batch_allocations a join inventory_batches b on b.id=a.batch_id join sale_items i on i.id=a.item_id join products p on p.id=i.product_id where i.sale_id=$1 and i.id=any($2::uuid[]) order by i.id,a.id`,
      s.id,
      lines.map((x) => x.id),
    );
    let sum = new Decimal(0);
    for (const [n, a] of rows.entries()) {
      if (!n || rows[n - 1].item_id !== a.item_id) sum = new Decimal(0);
      const amount =
        rows[n + 1]?.item_id === a.item_id
          ? new Decimal(a.net)
              .mul(a.quantity)
              .div(a.base)
              .toDP(2, Decimal.ROUND_DOWN)
          : new Decimal(a.net).minus(sum);
      sum = sum.add(amount);
      const r = await t.insert("sales_return_items", {
        return_id: h.id,
        allocation_id: a.id,
        quantity: a.quantity,
        amount: amount.toFixed(2),
      });
      await t.move(
        "return",
        "returned",
        r.id,
        s.warehouse_id,
        a.batch_id,
        a.quantity,
      );
      if (a.medicine) {
        const adj = await t.insert("stock_adjustments", {
          warehouse_id: s.warehouse_id,
          number: uid(),
          reason: "quarantine return " + r.id,
        });
        const item = await t.insert("stock_adjustment_items", {
          adjustment_id: adj.id,
          batch_id: a.batch_id,
          difference: "-" + a.quantity,
        });
        await t.move(
          "adjust",
          "adjustment",
          item.id,
          s.warehouse_id,
          a.batch_id,
          a.quantity,
        );
        await t.insert("quarantine_items", {
          returned_id: r.id,
          adjustment_id: item.id,
          cost: new Decimal(a.cost).mul(a.quantity).toFixed(2),
        });
      }
    }
    const invoice = await t.one(
      "select id from invoices where sale_id=$1",
      s.id,
    );
    const tax = await t.one(
      "select case when count(tax_rate)=$2 then sum(tax) end tax from invoice_items where item_id=any($1::uuid[])",
      lines.map((x) => x.id),
      lines.length,
    );
    await t.insert("credit_notes", {
      tax: tax.tax,
      invoice_id: invoice.id,
      number: uid(),
      return_id: h.id,
      amount: total,
    });
    const refunds = [];
    const session = due.gt(0) ? await drawer(t, d.session_id) : undefined;
    for (const p of await t.rows(
      "select p.payment_id,p.amount-coalesce((select sum(f.amount) from refunds f join sales_returns r on r.id=f.return_id where f.payment_id=p.payment_id and r.sale_id=p.sale_id),0) amount from payment_allocations p where p.sale_id=$1 order by p.id",
      s.id,
    )) {
      if (!due.gt(0)) break;
      const amount = Decimal.min(due, p.amount);
      if (!amount.gt(0)) continue;
      due = due.minus(amount);
      const refund = await t.insert("refunds", {
        request_key: uid(),
        payment_id: p.payment_id,
        return_id: h.id,
        amount: amount.toFixed(2),
      });

      if (session) {
        await t.insert("cash_movements", {
          session_id: session,
          amount: "-" + amount.toFixed(2),
          payment_id: p.payment_id,
          reason: "refund " + refund.id,
        });
      }
      refunds.push(refund);
    }
    if (due.gt(0)) fail("refund_incomplete");
    return { ...h, refunds };
  },
);
