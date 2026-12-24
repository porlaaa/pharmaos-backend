import { page, list } from "./core";
import Decimal from "decimal.js";
import {
  get,
  post,
  resource,
  id,
  str,
  money,
  uid,
  fail,
  Tx,
  Row,
} from "./core";
export async function payment(t: Tx, s: Row, amount: string, session?: string) {
  return collect(t, [{ sale_id: s.id, amount }], amount, session);
}
async function collect(
  t: Tx,
  allocations: { sale_id: string; amount: string }[],
  amount: string,
  session?: string,
) {
  if (!new Decimal(amount).gt(0)) fail("invalid_amount");
  const method = await t.one(
    "select id from payment_methods where code='CASH'",
  );
  const p = await t.insert("payments", {
    request_key: uid(),
    branch_id: t.branch,
    method_id: method.id,
    amount,
  });
  for (const a of allocations)
    await t.insert("payment_allocations", { ...a, payment_id: p.id });
  session = await drawer(t, session);
  if (session) {
    await t.insert("cash_movements", {
      session_id: session,
      amount,
      payment_id: p.id,
      reason: "cash sale",
    });
  }
  const receipt = await t.insert("receipts", {
    payment_id: p.id,
    number: uid(),
  });
  return { payment_id: p.id, receipt };
}
resource("cash/registers", "cash_registers", "pos", {
  branch_id: id,
  code: str,
});
post("cash/open", "pos", { register_id: id, opening: money }, (t, d) =>
  t.insert("cash_sessions", { ...d, employee_id: t.employee }),
);

export async function drawer(t: Tx, requested?: string) {
  const open = await t.rows(
    "select id from cash_sessions where employee_id=$1 and closed_at is null and ($2::uuid is null or id=$2) order by id for update",
    t.employee,
    requested,
  );
  if (open.length === 1) return open[0].id;
  if (
    requested ||
    open.length ||
    (
      await t.rows(
        "select 1 from cash_registers where branch_id=$1 limit 1",
        t.branch,
      )
    ).length
  )
    fail("cash_session_required");
}
get("cash/history", "pos", page, (t, d) =>
  list(
    t,
    "select * from cash_sessions where employee_id=$1 and closed_at is not null",
    d,
    "r.closed_at desc,r.id",
    [t.employee],
  ),
);
post(
  "cash/close",
  "pos",
  { id, counted: money, reason: str.optional() },
  async (t, d) => {
    await t.one(
      "select id from cash_sessions where id=$1 and employee_id=$2 and closed_at is null for update",
      d.id,
      t.employee,
    );
    const row = await t.one(
      "select opening+coalesce((select sum(amount) from cash_movements where session_id=$1),0) expected from cash_sessions where id=$1",
      d.id,
    );
    const diff = new Decimal(d.counted).minus(row.expected);
    if (!diff.isZero() && !d.reason) fail("cash_reason_required");
    return t.one(
      "update cash_sessions set closed_at=clock_timestamp(),expected=$2,counted=$3,difference=$4,reason=$5 where id=$1 returning *",
      d.id,
      row.expected,
      d.counted,
      diff.toFixed(2),
      d.reason,
    );
  },
);
post(
  "payments",
  "pos",
  { sale_id: id, amount: money, session_id: id.optional() },
  async (t, d) => {
    const s = await t.one(
      "select * from sales where id=$1 and status='posted' for update",
      d.sale_id,
    );
    const ar = await t.one(
      "select outstanding from accounts_receivable where id=$1",
      s.id,
    );
    if (new Decimal(d.amount).gt(ar.outstanding)) fail("overpayment");
    return payment(t, s, d.amount, d.session_id);
  },
);

post(
  "payments/customer",
  "pos",
  { customer_id: id, amount: money, session_id: id.optional() },
  async (t, d) => {
    t.require("wholesale");
    await t.rows(
      "select id from sales where customer_id=$1 and status='posted' order by id for update",
      d.customer_id,
    );
    const debts = await t.rows(
      "select a.id,a.outstanding from accounts_receivable a join invoices i on i.sale_id=a.id where a.customer_id=$1 and a.outstanding>0 order by i.due_on nulls last,i.created_at,a.id",
      d.customer_id,
    );
    let left = new Decimal(d.amount);
    const parts = [];
    for (const bill of debts) {
      if (!left.gt(0)) break;
      const amount = Decimal.min(left, bill.outstanding);
      parts.push({ sale_id: bill.id, amount: amount.toFixed(2) });
      left = left.minus(amount);
    }
    if (left.gt(0)) fail("overpayment");
    return {
      ...(await collect(t, parts, d.amount, d.session_id)),
      allocations: parts,
    };
  },
);
