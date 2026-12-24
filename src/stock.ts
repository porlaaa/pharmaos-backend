import { page, list } from "./core";
import { z } from "zod";
import Decimal from "decimal.js";
import {
  Tx,
  resource,
  get,
  post,
  id,
  str,
  date,
  qty,
  money,
  fail,
  uid,
} from "./core";
export const stock = { warehouse_id: id, batch_id: id };
export const lot = { product_id: id, lot: str, expires_on: date, cost: money };
resource("warehouses", "warehouses", "inventory", {
  branch_id: id.optional(),
  code: str,
  central: z.boolean(),
});
resource("batches", "inventory_batches", "inventory", lot);
resource("reorder", "reorder_rules", "inventory", {
  warehouse_id: id,
  product_id: id,
  minimum: qty,
  target: qty,
});
get("branches", "read", {}, (t) => t.rows("select * from branches"));
get("inventory/reservations", "inventory", page, (t, d) =>
  list(
    t,
    `select r.*,r.expires_at<=now() expired from stock_reservations r
  where exists(select from inventory_movements m where m.reservation_id=r.id and m.action='reserve')
  and not exists(select from inventory_movements m where m.reservation_id=r.id and m.action='release')
  `,
    d,
    "r.expires_at,r.id",
  ),
);
post("inventory/release-expired", "inventory", {}, releaseExpired);
export async function releaseExpired(t: Tx) {
  const expired =
    await t.rows(`select * from stock_reservations r where expires_at<=now()
 and exists(select from inventory_movements m where m.reservation_id=r.id and m.action='reserve')
 and not exists(select from inventory_movements m where m.reservation_id=r.id and m.action='release')
 order by batch_id,id limit 100 for update skip locked`);
  for (const r of expired)
    await t.move(
      "release",
      "reservation",
      r.id,
      r.warehouse_id,
      r.batch_id,
      r.quantity,
    );
  return { released: expired.length };
}
get(
  "inventory/balances",
  "read",
  { warehouse_id: id, product_id: id.optional() },
  (t, d) =>
    t.rows(
      `select v.warehouse_id,v.batch_id,v.product_id,p.name,b.lot,v.on_hand,v.reserved,v.available,v.expires_on,v.recalled ${t.can("report") ? ",v.book_value" : ""} from stock_value v join products p on p.id=v.product_id join inventory_batches b on b.id=v.batch_id where v.warehouse_id=$1 and ($2::uuid is null or v.product_id=$2) order by p.sku,v.expires_on,v.batch_id`,
      d.warehouse_id,
      d.product_id,
    ),
);
get("inventory/trace", "inventory", { batch_id: id }, (t, d) =>
  t.rows(
    "select * from inventory_movements where batch_id=$1 order by created_at,id",
    d.batch_id,
  ),
);
get(
  "inventory/fefo",
  "inventory",
  { warehouse_id: id, product_id: id },
  (t, d) =>
    t.rows("select * from fefo($1,$2,$3)", t.org, d.warehouse_id, d.product_id),
);
post(
  "inventory/reserve",
  "inventory",
  { ...stock, quantity: qty, expires_at: z.iso.datetime() },
  async (t, d) => {
    const r = await t.insert("stock_reservations", d);
    await t.move(
      "reserve",
      "reservation",
      r.id,
      d.warehouse_id,
      d.batch_id,
      d.quantity,
    );
    return r;
  },
);
post("inventory/release", "inventory", { id }, async (t, d) => {
  const r = await t.one(
    "select * from stock_reservations where id=$1 for update",
    d.id,
  );
  return t.move(
    "release",
    "reservation",
    r.id,
    r.warehouse_id,
    r.batch_id,
    r.quantity,
  );
});
post(
  "inventory/adjust",
  "inventory",
  {
    ...stock,
    quantity: qty,
    direction: z.enum(["add", "remove"]),
    reason: str,
  },
  async (t, d) => {
    const a = await t.insert("stock_adjustments", {
      number: uid(),
      warehouse_id: d.warehouse_id,
      reason: d.reason,
    });
    const i = await t.insert("stock_adjustment_items", {
      adjustment_id: a.id,
      batch_id: d.batch_id,
      difference: (d.direction === "remove" ? "-" : "") + d.quantity,
    });
    return t.move(
      "adjust",
      "adjustment",
      i.id,
      d.warehouse_id,
      d.batch_id,
      d.quantity,
    );
  },
);
post(
  "inventory/count",
  "inventory",
  { ...stock, counted: z.string().regex(/^\d{1,10}(\.\d{1,6})?$/) },
  async (t, d) => {
    const a = await t.insert("stock_counts", {
      number: uid(),
      warehouse_id: d.warehouse_id,
      status: "posted",
    });
    const { on_hand } = await t.one(
      "select on_hand from inventory_balances where warehouse_id=$1 and batch_id=$2 for update",
      d.warehouse_id,
      d.batch_id,
    );
    return t.insert("stock_count_items", {
      count_id: a.id,
      batch_id: d.batch_id,
      counted: d.counted,
      expected: on_hand,
    });
  },
);
post(
  "inventory/recall",
  "pharmacy",
  { batch_id: id, reference: str, reason: str },
  async (t, d) => {
    const { product_id } = await t.one(
      "select product_id from inventory_batches where id=$1 for update",
      d.batch_id,
    );
    const r = await t.insert("product_recalls", {
      product_id,
      reference: d.reference,
      reason: d.reason,
    });
    return t.insert("product_recall_batches", {
      recall_id: r.id,
      product_id,
      batch_id: d.batch_id,
    });
  },
);
post(
  "transfers",
  "transfer",
  {
    source_id: id,
    destination_id: id,
    batch_id: id,
    quantity: qty,
    additional: z
      .array(z.strictObject({ batch_id: id, quantity: qty }))
      .max(49)
      .optional(),
  },
  async (t, d) => {
    t.require("central");
    const h = await t.insert("stock_transfers", {
      source_id: d.source_id,
      destination_id: d.destination_id,
      number: uid(),
    });
    const batches = [d, ...(d.additional ?? [])];
    if (new Set(batches.map((x) => x.batch_id)).size !== batches.length)
      fail("duplicate_lot");
    for (const x of batches) {
      const { product_id } = await t.one(
        "select product_id from inventory_batches where id=$1",
        x.batch_id,
      );
      const i = await t.insert("stock_transfer_items", {
        transfer_id: h.id,
        product_id,
        quantity: x.quantity,
      });
      await t.insert("stock_transfer_batch_allocations", {
        item_id: i.id,
        product_id,
        batch_id: x.batch_id,
        quantity: x.quantity,
      });
    }
    return h;
  },
);

const parcels = `select a.*,h.source_id,h.destination_id,h.id transfer_id,b.lot,p.name,a.quantity-coalesce((select sum(m.quantity) from inventory_movements m where m.transfer_id=a.id and m.action='arrival'),0)-coalesce((select sum(quantity) from transfer_losses l where l.allocation_id=a.id),0) remaining
from stock_transfers h join stock_transfer_items i on i.transfer_id=h.id join stock_transfer_batch_allocations a on a.item_id=i.id join inventory_batches b on b.id=a.batch_id join products p on p.id=a.product_id`;
get("transfers", "transfer", page, (t, d) => {
  t.require("central");
  return list(
    t,
    `select h.*,case when exists(select from transfer_cancellations c where c.transfer_id=h.id) then 'cancelled'
 when not exists(select from (${parcels}) x where x.transfer_id=h.id and x.remaining>0) then 'done'
 when exists(select from api_dispatch d where d.transfer_id=h.id) then 'in_transit' else 'draft' end status from stock_transfers h`,
    d,
  );
});
get("transfers/lines", "transfer", { id }, tLines);
async function tLines(t: Tx, d: { id: string }) {
  t.require("central");
  return t.rows(parcels + " where h.id=$1 order by a.batch_id", d.id);
}
async function lockTransfer(t: Tx, key: string) {
  t.require("central");
  await t.one("select id from stock_transfers where id=$1 for update", key);
  if (
    (
      await t.rows(
        "select from transfer_cancellations where transfer_id=$1",
        key,
      )
    ).length
  )
    fail("cancelled");
}
post("transfers/cancel", "transfer", { id, reason: str }, async (t, d) => {
  await lockTransfer(t, d.id);
  if (
    (
      await t.rows(
        "select from api_dispatch where transfer_id=$1 union all select from stock_transfer_items i join stock_transfer_batch_allocations a on a.item_id=i.id join inventory_movements m on m.transfer_id=a.id where i.transfer_id=$1",
        d.id,
      )
    ).length
  )
    fail("already_dispatched");
  return t.insert("transfer_cancellations", {
    transfer_id: d.id,
    employee_id: t.employee,
    reason: d.reason,
  });
});
post("transfers/approve", "approve", { id }, async (t, d) => {
  await lockTransfer(t, d.id);
  const lines = await tLines(t, d);
  if (!lines.length) fail("not_found", 404);
  await t.insert("api_dispatch", {
    transfer_id: d.id,
    approved_by: t.employee,
  });
  const moved = [];
  for (const x of lines)
    moved.push(
      await t.move(
        "dispatch",
        "transfer",
        x.id,
        x.source_id,
        x.batch_id,
        x.quantity,
      ),
    );
  return moved;
});
get("transfers/losses", "transfer", page, (t, d) => {
  t.require("central");
  return list(
    t,
    "select l.*,b.lot,h.number,round(l.quantity*b.cost,2) cost from transfer_losses l join stock_transfer_batch_allocations a on a.id=l.allocation_id join inventory_batches b on b.id=a.batch_id join stock_transfer_items i on i.id=a.item_id join stock_transfers h on h.id=i.transfer_id",
    d,
  );
});
post(
  "transfers/loss",
  "transfer",
  { id, allocation_id: id, quantity: qty, reason: str },
  async (t, d) => {
    t.require("approve");
    await lockTransfer(t, d.id);
    await t.one("select 1 from api_dispatch where transfer_id=$1", d.id);
    const parcel = (await tLines(t, d)).find((x) => x.id === d.allocation_id);
    if (!parcel || new Decimal(d.quantity).gt(parcel.remaining))
      fail("over_receipt");
    return t.insert("transfer_losses", {
      employee_id: t.employee,
      allocation_id: d.allocation_id,
      quantity: d.quantity,
      reason: d.reason,
    });
  },
);
post(
  "transfers/receive",
  "transfer",
  { id, allocation_id: id.optional(), quantity: qty.optional() },
  async (t, d) => {
    if (!!d.quantity !== !!d.allocation_id) fail("invalid_input", 400);
    await lockTransfer(t, d.id);
    await t.one("select 1 from api_dispatch where transfer_id=$1", d.id);
    const moved = [];
    for (const x of await tLines(t, d)) {
      if (d.allocation_id && d.allocation_id !== x.id) continue;
      const amount = d.quantity ?? x.remaining;
      if (new Decimal(amount).gt(x.remaining)) fail("over_receipt");
      if (new Decimal(amount).isZero()) continue;
      const receipt = await t.insert("transfer_receipts", {
        allocation_id: x.id,
        quantity: amount,
        employee_id: t.employee,
      });
      moved.push(
        await t.move(
          "arrival",
          "transfer",
          x.id,
          x.destination_id,
          x.batch_id,
          amount,
          receipt.id,
        ),
      );
    }
    if (!moved.length) fail("nothing_remaining");
    return moved;
  },
);
export async function allocate(t: Tx, w: string, p: string, amount: Decimal) {
  const lots = await t.rows("select * from fefo($1,$2,$3)", t.org, w, p);
  const result = [];
  for (const b of lots) {
    const part = Decimal.min(amount, b.available);
    result.push({ batch_id: b.batch, quantity: part.toFixed() });
    amount = amount.minus(part);
    if (amount.eq(0)) return result;
  }
  return fail("insufficient_stock");
}

get("inventory/counts", "inventory", page, (t, d) =>
  list(
    t,
    `select c.id,c.created_at,c.number,c.warehouse_id,i.batch_id,i.expected,i.counted,i.counted-i.expected difference,a.approved_by_id approved_by,a.reason from stock_counts c join stock_count_items i on i.count_id=c.id left join stock_adjustments a on a.count_id=c.id`,
    d,
  ),
);
post(
  "inventory/approve-count",
  "inventory",
  { id, reason: str },
  async (t, d) => {
    t.require("approve");
    const c = await t.one(
      `select c.warehouse_id,i.*,i.counted-i.expected difference from stock_counts c join stock_count_items i on i.count_id=c.id where c.id=$1 for update of c`,
      d.id,
    );
    const balance = await t.one(
      "select on_hand from inventory_balances where warehouse_id=$1 and batch_id=$2 for update",
      c.warehouse_id,
      c.batch_id,
    );
    if (!new Decimal(c.expected).eq(balance.on_hand)) fail("stale_count");
    if (new Decimal(c.difference).isZero()) fail("no_variance");
    const a = await t.insert("stock_adjustments", {
      warehouse_id: c.warehouse_id,
      number: uid(),
      count_id: d.id,
      approved_by_id: t.employee,
      reason: d.reason,
    });
    const item = await t.insert("stock_adjustment_items", {
      adjustment_id: a.id,
      batch_id: c.batch_id,
      difference: c.difference,
    });
    return t.move(
      "adjust",
      "adjustment",
      item.id,
      c.warehouse_id,
      c.batch_id,
      new Decimal(c.difference).abs().toFixed(),
    );
  },
);
get("inventory/quarantine", "inventory", page, (t, d) =>
  list(
    t,
    `select q.id,q.created_at,s.warehouse_id,p.name,b.lot,r.quantity,q.cost,x.created_at disposed_at,x.reason from quarantine_items q join sales_return_items r on r.id=q.returned_id join sale_item_batch_allocations a on a.id=r.allocation_id join inventory_batches b on b.id=a.batch_id join products p on p.id=b.product_id join sales_returns h on h.id=r.return_id join sales s on s.id=h.sale_id left join quarantine_disposals x on x.item_id=q.id`,
    d,
  ),
);
post("inventory/dispose", "inventory", { id, reason: str }, async (t, d) => {
  t.require("pharmacy");
  await t.one("select id from quarantine_items where id=$1", d.id);
  return t.insert("quarantine_disposals", {
    item_id: d.id,
    employee_id: t.employee,
    reason: d.reason,
  });
});
