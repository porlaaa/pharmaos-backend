import { z } from "zod";
import { get, date, fail } from "./core";
const range = { from: date, to: date };
// Signed events keep returns in the period in which they occurred.
const revenue = `with events as (
select id sale_id,posted_at at_time,total net,1 sign from sales where status='posted'
union all select sale_id,created_at,-total,-1 from sales_returns
), period as (
select e.*,s.branch_id,s.customer_id,s.wholesale_id from events e join sales s on s.id=e.sale_id
where at_time >= $1::date and at_time < $2::date+1
)`;
for (const [path, group] of Object.entries({
  hourly: "extract(hour from at_time)",
  daily: "at_time::date",
  monthly: "date_trunc('month',at_time)::date",
  branch: "branch_id",
  customers: "customer_id",
  wholesale: "wholesale_id",
  cashiers: "c.employee_id",
})) {
  get("reports/" + path, "report", range, (t, d) =>
    t.rows(
      revenue +
        " select " +
        group +
        " bucket,sum(net) net from period p left join api_cashiers c using(sale_id) " +
        (path === "wholesale" ? "where wholesale_id is not null" : "") +
        " group by 1 order by 1",
      d.from,
      d.to,
    ),
  );
}
const lines = `with lines as (
select i.product_id,s.posted_at created_at, i.quantity*i.factor units,round(i.quantity*i.unit_price,2)-i.discount net,
(select sum(a.quantity*b.cost) from sale_item_batch_allocations a join inventory_batches b on b.id=a.batch_id where a.item_id=i.id) cost
from sales s join sale_items i on i.sale_id=s.id where s.status='posted'
union all select a.product_id,r.created_at,-r.quantity,-r.amount,-r.quantity*b.cost from sales_return_items r join sale_item_batch_allocations a on a.id=r.allocation_id join inventory_batches b on b.id=a.batch_id)
,filtered as (select * from lines where created_at>=$1::date and created_at<$2::date+1)`;
get("reports/product", "report", range, (t, d) =>
  t.rows(
    lines +
      " select product_id,p.name,sum(units) units,sum(net) net from filtered join products p on p.id=product_id group by product_id,p.name order by units desc",
    d.from,
    d.to,
  ),
);
get("reports/profit", "report", range, (t, d) =>
  t.one(
    lines +
      " select coalesce(sum(net),0) net,coalesce(round(sum(net-cost),2),0) gross_profit, (select coalesce(sum(q.cost),0) from quarantine_items q where q.created_at>=$1::date and q.created_at<$2::date+1) quarantine_cost from filtered",
    d.from,
    d.to,
  ),
);
get("reports/purchases", "report", range, (t, d) =>
  t.rows(
    `select supplier_id,sum(total) ordered from purchase_orders where status='posted' and created_at>=$1::date and created_at<$2::date+1 group by 1`,
    d.from,
    d.to,
  ),
);
get("reports/receivables", "report", {}, (t) =>
  t.rows(
    "select a.*,c.name,i.number,i.due_on,current_date-i.due_on overdue_days from accounts_receivable a left join invoices i on i.sale_id=a.id left join customers c on c.id=a.customer_id where outstanding<>0",
  ),
);
get("reports/valuation", "report", {}, (t) =>
  t.rows(
    "select warehouse_id,sum(book_value) valuation from stock_value group by 1",
  ),
);
get("reports/low-stock", "inventory", {}, (t) =>
  t.rows("select * from reorder_alerts"),
);
get("reports/expiry", "inventory", { through: date }, (t, d) =>
  t.rows(
    "select * from stock_value where expires_on<=$1 and on_hand>0 order by expires_on",
    d.through,
  ),
);
get("reports/settlements", "report", range, (t, d) =>
  t.one(
    "select coalesce(sum(amount),0) cash_net from (select created_at,amount from payments union all select created_at,-amount from refunds) x where created_at>=$1::date and created_at<$2::date+1",
    d.from,
    d.to,
  ),
);

get(
  "reports/khay9",
  "report",
  { ...range, location: z.enum(["branch", "central"]).default("branch") },
  async (t, d) => {
    if (d.from > d.to) fail("invalid_date_range", 400);
    const central = d.location === "central";
    if (central) {
      t.require("central");
      t.require("purchase");
      await t.rows("select set_config('app.all_branches','on',true)");
    }
    return t.rows(
      `select to_char(i.created_at at time zone 'Asia/Bangkok','DD/MM/YYYY') purchase_date,
 s.name seller_name,p.name drug_name,b.lot,i.quantity,p.base_unit
 from goods_receipt_items i
 join warehouses w on w.org_id=i.org_id and w.id=i.warehouse_id
 join purchase_orders o on o.org_id=i.org_id and o.id=i.purchase_id
 join suppliers s on s.org_id=i.org_id and s.id=o.supplier_id
 join products p on p.org_id=i.org_id and p.id=i.product_id
 join product_attributes a on a.org_id=p.org_id and a.product_id=p.id and a.attribute='khay_forms'
 join inventory_batches b on b.org_id=i.org_id and b.id=i.batch_id
 where i.org_id=$1 and (case when $2::boolean then w.central else w.branch_id=$3 end)
 and case when a.attribute='khay_forms' then '9'=any(a.value::text[]) else false end
 and i.created_at >= ($4::date::timestamp at time zone 'Asia/Bangkok')
 and i.created_at < (($5::date+1)::timestamp at time zone 'Asia/Bangkok')
 order by i.created_at,i.id`,
      t.org,
      central,
      t.branch,
      d.from,
      d.to,
    );
  },
);

get("reports/tax", "report", range, (t, d) =>
  t.rows(
    `with events as (
select i.number, s.posted_at event_at,i.total amount,case when count(v.tax_rate)=count(*) then sum(v.tax) end tax from invoices i join sales s on s.id=i.sale_id join invoice_items v on v.invoice_id=i.id group by i.id,s.posted_at
union all select number,created_at,-amount,-tax from credit_notes)
select * from events where event_at>=$1::date and event_at<$2::date+1 order by event_at,number`,
    d.from,
    d.to,
  ),
);

get("reports/operations", "finance", range, (t, d) =>
  t.one(
    lines +
      `
,totals as (select coalesce(round(sum(net-cost),2),0) gross_profit from filtered),
entries as (select coalesce(sum(amount) filter(where kind='income'),0) income,coalesce(sum(amount) filter(where kind='expense'),0) expense from operating_entries where created_at>=$1::date and created_at<$2::date+1),
loss as (select coalesce(sum(cost),0) quarantine_cost from quarantine_items where created_at>=$1::date and created_at<$2::date+1)
select *,gross_profit+income-expense-quarantine_cost operating_result from totals,entries,loss`,
    d.from,
    d.to,
  ),
);
get("reports/margin", "report", range, (t, d) =>
  t.rows(
    lines +
      " select p.name,p.sku,sum(units) units,sum(net) net,round(sum(net-cost),2) gross_profit from filtered f join products p on p.id=f.product_id group by p.id order by gross_profit desc",
    d.from,
    d.to,
  ),
);
get("reports/overview", "report", range, async (t, d) => {
  t.require("central");
  await t.rows("select set_config('app.all_branches','on',true)");
  return t.rows(
    revenue +
      " select b.name,sum(net) net,count(*) filter(where sign=1) bills,round(avg(net) filter(where sign=1),2) avg_sale from period p join branches b on b.id=p.branch_id group by b.id order by net desc",
    d.from,
    d.to,
  );
});
get("reports/recalls", "pharmacy", range, (t, d) =>
  t.rows(
    `select s.number,s.posted_at,p.name,b.lot,c.name customer,a.quantity,r.reference from product_recall_batches x join product_recalls r on r.id=x.recall_id join inventory_batches b on b.id=x.batch_id join products p on p.id=b.product_id join sale_item_batch_allocations a on a.batch_id=b.id join sale_items i on i.id=a.item_id join sales s on s.id=i.sale_id left join customers c on c.id=s.customer_id where s.posted_at>=$1::date and s.posted_at<$2::date+1 order by s.posted_at`,
    d.from,
    d.to,
  ),
);
for (const code of ["10", "11", "13"])
  get("reports/khay" + code, "pharmacy", range, (t, d) =>
    t.rows(
      `select m.created_at,s.number,p.name,b.lot,m.quantity,p.base_unit,e.name pharmacist_name from medicine_sale_records m join products p on p.id=m.product_id join sales s on s.id=m.sale_id join inventory_batches b on b.id=m.batch_id left join employees e on e.id=m.employee_id join product_attributes a on a.product_id=p.id and a.attribute='khay_forms' where case when a.attribute='khay_forms' then $3=any(a.value::text[]) else false end and m.created_at>=$1::date and m.created_at<$2::date+1 order by m.created_at`,
      d.from,
      d.to,
      code,
    ),
  );

get("reports/aging", "report", {}, (t) =>
  t.rows(
    `select a.customer_id,c.name,sum(a.outstanding) outstanding,coalesce(sum(a.outstanding) filter(where i.due_on<current_date),0) overdue, min(i.due_on) due_on from accounts_receivable a join customers c on c.id=a.customer_id join invoices i on i.sale_id=a.id where a.outstanding>0 group by a.customer_id,c.name order by due_on`,
  ),
);
get("reports/slow", "inventory", {}, (t) =>
  t.rows(
    `select v.warehouse_id,p.sku,p.name,sum(v.available) available,max(s.last_sale) last_sale_at,current_date-max(s.last_sale)::date idle_days from stock_value v join products p on p.id=v.product_id left join lateral (select max(m.created_at) last_sale from inventory_movements m where m.warehouse_id=v.warehouse_id and m.batch_id=v.batch_id and m.action='sale') s on true group by v.warehouse_id,p.id having sum(v.available)>0 and (max(s.last_sale) is null or max(s.last_sale)<current_date-30) order by last_sale_at nulls first`,
  ),
);
