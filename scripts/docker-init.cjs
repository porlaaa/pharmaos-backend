const { Client } = require("pg");
const { bootstrap } = require("./setup.cjs");
async function init() {
  const owner = new Client({
    host: "127.0.0.1",
    port: 5432,
    database: "pharmaos_dev",
    user: "postgres",
    password: process.env.POSTGRES_PASSWORD,
  });
  await owner.connect();
  try {
    const r = await owner.query(
      "select to_regclass('pharma.api_passwords') ready",
    );
    if (!r.rows[0].ready)
      await bootstrap(owner, process.env.APP_PASS, process.env.DEMO_PASSWORD);
  } finally {
    await owner.end();
  }
}
init().catch(() => {
  console.error(
    "Local initialization failed. Check credentials and volume state.",
  );
  process.exit(1);
});
