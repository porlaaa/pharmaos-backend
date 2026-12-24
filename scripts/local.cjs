const { Client, Pool } = require("pg");
const { join, dirname } = require("node:path"),
  fs = require("node:fs"),
  os = require("node:os"),
  crypto = require("node:crypto"),
  { execFileSync } = require("node:child_process");
const { bootstrap } = require("./setup.cjs");
const secret = () => crypto.randomBytes(32).toString("hex");
async function local(password) {
  const bin = join(
    dirname(require.resolve("@embedded-postgres/windows-x64")),
    "../native/bin",
  );
  const dir = fs.mkdtempSync(join(os.tmpdir(), "pharma-api-"));
  const config = {
    host: "127.0.0.1",
    user: "local_owner",
    password: secret(),
    port: 0,
    database: "postgres",
    ssl: false,
  };
  function run(name, ...args) {
    execFileSync(join(bin, name + ".exe"), args, {
      stdio: "ignore",
      windowsHide: true,
    });
  }
  const pw = dir + ".auth";
  fs.writeFileSync(pw, config.password, { flag: "wx", mode: 0o600 });
  try {
    run(
      "initdb",
      "-D",
      dir,
      "-U",
      config.user,
      "-A",
      "scram-sha-256",
      "--pwfile=" + pw,
      "-E",
      "UTF8",
      "--locale=C",
    );
  } finally {
    fs.unlinkSync(pw);
  }
  config.port = await new Promise((resolve, reject) => {
    const server = require("node:net").createServer();
    server.once("error", reject);
    server.listen(0, config.host, () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
  run(
    "pg_ctl",
    "-D",
    dir,
    "-l",
    join(dir, "local.log"),
    "-o",
    "-h 127.0.0.1 -p " + config.port,
    "-w",
    "start",
  );
  const stop = () => run("pg_ctl", "-D", dir, "-m", "fast", "-w", "stop");
  try {
    const c = new Client(config);
    await c.connect();
    await c.query("CREATE DATABASE pharmaos_dev");
    await c.end();
    config.database = "pharmaos_dev";
    const owner = new Client(config);
    await owner.connect();
    const apiPassword = secret();
    const jobs = await bootstrap(owner, apiPassword, password);
    process.env.JWT_SECRET = secret();
    const db = new Pool({
      ...config,
      password: apiPassword,
      user: "pharma_api",
      options:
        "-c search_path=pharma,pg_catalog -c timezone=Asia/Bangkok -c statement_timeout=12000 -c lock_timeout=4000",
    });
    return {
      db,
      jobs,
      owner,
      close: async () => {
        try {
          await db.end();
          await owner.end();
        } finally {
          stop();
        }
      },
    };
  } catch (e) {
    stop();
    throw e;
  }
}
module.exports = { local };
