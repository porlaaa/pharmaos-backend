const { local } = require("./local.cjs");
const { buildApp } = require("../dist/app");
async function main() {
  if (!process.env.DEMO_PASSWORD) throw Error("Set DEMO_PASSWORD first");
  const s = await local(process.env.DEMO_PASSWORD);
  try {
    const { app } = await buildApp(s.db);
    await app.listen(3000, "127.0.0.1");
    console.log("http://127.0.0.1:3000/docs | demo-1");
    console.table(
      (
        await s.owner.query(
          "select org_id,code,id branch_id from branches order by code",
        )
      ).rows,
    );
    const stop = async () => {
      await app.close();
      await s.close();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch (e) {
    await s.close();
    throw e;
  }
}
main().catch((e) => {
  console.error("Demo startup failed", e.code || "check configuration");
  process.exit(1);
});
