import "dotenv/config";
import { schedule } from "./scheduler";
import { buildApp } from "./app";
import { pool } from "./core";
async function main() {
  const db = pool();
  const { app } = await buildApp(db);
  const check = await db.query(
    "select current_user='pharma_api' and not rolsuper and not rolbypassrls and not pg_has_role(relowner,'MEMBER') ok from pg_roles,pg_class where rolname=current_user and pg_class.oid='pharma.sales'::regclass",
  );
  if (!check.rows[0]?.ok) throw Error("unsafe role");
  await app.listen(
    Number(process.env.PORT ?? 3000),
    process.env.BIND_HOST ?? "127.0.0.1",
  );
  const cancel = schedule(db);
  const stop = async () => {
    cancel();
    await app.close();
    await db.end();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
main().catch(() => {
  console.error("Startup failed. Verify role, TLS, schema and environment.");
  process.exit(1);
});
