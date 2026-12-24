const { readFileSync } = require("node:fs"),
  { join } = require("node:path"),
  bcrypt = require("bcryptjs");
const read = (f) => readFileSync(join(__dirname, "../..", f), "utf8");
async function bootstrap(owner, apiPassword, password) {
  if (
    password.length < 12 ||
    Buffer.byteLength(password) > 72 ||
    !/^[a-f0-9]{64}$/.test(apiPassword)
  )
    throw Error("demo password requirements");
  const check = await owner.query(
    "select current_database()='pharmaos_dev' and inet_server_addr()='127.0.0.1' and to_regnamespace('pharma') is null ok",
  );
  if (!check.rows[0].ok) throw Error("Requires empty local database");
  for (const f of [
    "database/schema.sql",
    "database/seeds/demo.sql",
    "backend/local.sql",
  ])
    await owner.query(read(f));
  await owner.query("set search_path=pharma,pg_catalog");
  await owner.query(
    "alter role pharma_api login password '" + apiPassword + "'",
  );
  const hash = await bcrypt.hash(password, 12);
  await owner.query(
    "insert into api_passwords select org_id,id,$1 from users where subject='demo-1'",
    [hash],
  );
  await owner.query(
    "insert into employee_branch_assignments(org_id,employee_id,branch_id) select e.org_id,e.id,b.id from employees e cross join branches b where e.staff_no='E1' on conflict do nothing",
  );
  await owner.query(
    "insert into permissions(org_id,code) select id,x from organizations cross join unnest(array['read','finance','pos','inventory','approve','purchase','transfer','catalog','pharmacy','credit','customers','wholesale','returns','discount','report','central','admin']) x",
  );
  await owner.query(
    "insert into role_permissions(org_id,role_id,permission_id) select r.org_id,r.id,p.id from roles r cross join permissions p where p.code='read' or r.code='cashier' and p.code='pos' or r.code='pharmacist' and p.code in ('pharmacy','pos') or r.code='warehouse' and p.code='inventory' or r.code='purchasing' and p.code='purchase' or r.code='manager' and p.code in ('report','approve','returns','discount')",
  );
  return (
    await owner.query(
      `select u.org_id org,u.id "user",a.branch_id branch from users u join employees e on e.user_id=u.id join employee_branch_assignments a on a.employee_id=e.id where u.subject='demo-1' order by a.branch_id limit 1`,
    )
  ).rows;
}
module.exports = { bootstrap };
