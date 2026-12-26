const request = require("supertest"),
  { randomUUID, randomBytes } = require("crypto");
const { local } = require("../scripts/local.cjs");
const { buildApp } = require("../dist/app");
const { lineTotal } = require("../dist/sales");
jest.setTimeout(90000);
let env, app, api, token, org, branch, db;
const pass = randomBytes(20).toString("hex");
const key = (s) =>
  require("crypto")
    .createHash("md5")
    .update("fictional:v1:" + s)
    .digest("hex")
    .replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5");
const read = async (sql, ...args) => (await env.owner.query(sql, args)).rows;
const login = async (subject = "demo-1") =>
  api
    .post("/api/v1/auth/login")
    .send({ org_id: org, subject, password: pass })
    .expect(201);
const call = (path, data, k = randomUUID(), auth = token, b = branch) =>
  api[data ? "post" : "get"]("/api/v1/" + path)
    .set("Authorization", "Bearer " + auth)
    .set("X-Branch-Id", b)
    .set("Idempotency-Key", k)
    .send(data);
const sale = (i, q = "1") => ({
  warehouse_id: key("w" + i),
  items: [{ unit_id: key("u" + i), quantity: q }],
});
beforeAll(async () => {
  env = await local(pass);
  db = env.db;
  ({ app } = await buildApp(db));
  api = request(app.getHttpServer());
  org = key("org");
  branch = key("br1");
  token = (await login()).body.access_token;
});
afterAll(async () => {
  await app?.close();
  await env?.close();
});
test("financial rounding per line", () =>
  expect(lineTotal("1.005", "1", "0").toFixed(2)).toBe("1.01"));
test("health, authorization, refresh rotation and logout", async () => {
  await api.get("/api/v1/health/ready").expect(200);
  await api.get("/api/v1/products").expect(401);
  const l = (await login()).body;
  const refresh = () =>
    api
      .post("/api/v1/auth/refresh")
      .send({ org_id: org, refresh_token: l.refresh_token });
  const r = await refresh().expect(201);
  await refresh().expect(401);
  await call("products", undefined, randomUUID(), l.access_token).expect(401);
  await call("auth/logout", {}, randomUUID(), r.body.access_token).expect(201);
  await call("auth/me", undefined, randomUUID(), r.body.access_token).expect(
    401,
  );
  token = (await login()).body.access_token;
});
test("RBAC, branch and tenant boundary, invalid fields", async () => {
  const [{ id }] = await read("select id from roles where code='cashier'");
  await call("admin/users", {
    subject: "limited",
    password: pass,
    role_id: id,
    staff_no: "E20",
    name: "Example",
    branch_id: branch,
  }).expect(201);
  const a = (await login("limited")).body.access_token;
  await call("admin/users", undefined, randomUUID(), a).expect(403);
  await call("products", undefined, randomUUID(), a, key("br2")).expect(403);
  await call("products", { org_id: org }).expect(400);
  await api
    .post("/api/v1/auth/login")
    .send({ org_id: randomUUID(), subject: "demo-1", password: pass })
    .expect(401);
  const rows = (await call("pos/sales")).body;
  expect(rows.every((s) => s.branch_id === branch)).toBe(true);
});
test("product, duplicate barcode rollback, conversion, import and validation", async () => {
  const product = {
    sku: "NEW",
    khay_forms: ["9", "11"],
    name: "Example",
    base_unit: "ea",
    category_id: key("other"),
    barcode: "TEST-ABC",
  };
  await call("products", { ...product, khay_forms: ["12"] }).expect(400);
  const r = await call("products", product).expect(201);
  await call("products", { ...product, sku: "NEW2" }).expect(409);
  expect(await read("select id from products where sku='NEW2'")).toHaveLength(
    0,
  );
  await call("units", {
    product_id: r.body.id,
    factor: "0",
    unit: "box",
  }).expect(400);
  await call("units", {
    product_id: r.body.id,
    factor: "12",
    unit: "box",
  }).expect(201);
  expect((await call("products/barcode?barcode=TEST-ABC")).body.id).toBe(
    r.body.id,
  );
  expect(
    (await call("products/validate-import", { items: [product] })).body.valid,
  ).toBe(false);
});
test("ingredient search preserves product and unit cardinality and branch scope", async () => {
  const product_id = key("p1");
  const [{ id: medicine_id }] = await read(
    "select id from medicine_details where product_id=$1",
    product_id,
  );
  for (const name of ["สารทดสอบ Alpha", "สารทดสอบ Beta"]) {
    const ingredient = await call("medicine/ingredients", { name }).expect(201);
    await call("medicine/composition", {
      medicine_id,
      ingredient_id: ingredient.body.id,
      strength: "1.25",
      unit: "mg",
    }).expect(201);
  }
  const q = encodeURIComponent("สารทดสอบ");
  const products = await call("products?q=" + q).expect(200);
  expect(products.body.map((p) => p.id)).toEqual([product_id]);
  const catalog = "pos/catalog?q=" + q + "&warehouse_id=";
  const rows = (await call(catalog + key("w1")).expect(200)).body;
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.every((r) => r.id === product_id)).toBe(true);
  expect(new Set(rows.map((r) => r.unit_id)).size).toBe(rows.length);
  await call(catalog + key("w2")).expect(404);
});
test("purchase approval, partial receipt, duplicate replay, vendor return", async () => {
  const h = await call("purchases", {
    supplier_id: key("v1"),
    warehouse_id: key("w0"),
    items: [{ unit_id: key("box1"), quantity: "2", unit_price: "50" }],
  }).expect(201);
  await call("purchases/approve", { id: h.body.id }).expect(201);
  const body = {
      line_id: h.body.items[0].id,
      quantity: "12",
      lot: "NEW",
      expires_on: "2080-01-01",
    },
    k = randomUUID();
  const r = await call("purchases/receive", body, k).expect(201);
  expect((await call("purchases/receive", body, k)).body.id).toBe(r.body.id);
  await call("purchases/receive", body).expect(409);
  await call("purchases/receive", { ...body, quantity: "8" }).expect(201);

  const p = (
    await read(
      "select p.* from products p join product_units u on u.product_id=p.id where u.id=$1",
      key("box1"),
    )
  )[0];
  const tag = (khay_forms) =>
    api
      .patch("/api/v1/products")
      .set("Authorization", "Bearer " + token)
      .set("X-Branch-Id", branch)
      .set("Idempotency-Key", randomUUID())
      .send({ id: p.id, name: p.name, category_id: p.category_id, khay_forms })
      .expect(200);
  const report = "reports/khay9?from=2000-01-01&to=2099-01-01";
  const lots = async (location) =>
    (await call(report + "&location=" + location).expect(200)).body.filter(
      (x) => x.lot === "NEW",
    );
  expect(await lots("central")).toHaveLength(0);
  await tag(["9", "13"]);
  expect(
    (await call("products/detail?id=" + p.id)).body.product.khay_forms,
  ).toEqual(["9", "13"]);
  expect(await lots("branch")).toHaveLength(0);
  expect(
    (await lots("central"))
      .map((x) => Number(x.quantity))
      .sort((a, b) => a - b),
  ).toEqual([8, 12]);
  await tag([]);
  expect(await lots("central")).toHaveLength(0);
  await call("reports/khay9?from=2026-02-01&to=2026-01-01").expect(400);
  await call("purchases/return", {
    received_id: r.body.id,
    quantity: "1",
  }).expect(201);
});
test("transfers, reservations, adjustments and FEFO", async () => {
  const a = await call("transfers", {
    source_id: key("w0"),
    destination_id: key("w1"),
    batch_id: key("b1-2"),
    quantity: "2",
  }).expect(201);
  const body = { id: a.body.id };
  await call("transfers/approve", body).expect(201);
  await call("transfers/receive", body).expect(201);
  await call("transfers/receive", body).expect(409);
  const stock = { warehouse_id: key("w1"), batch_id: key("b1-2") };
  await call("inventory/adjust", {
    ...stock,
    direction: "remove",
    quantity: "30",
    reason: "test",
  }).expect(409);
  await call("inventory/adjust", {
    ...stock,
    direction: "add",
    quantity: "1",
    reason: "test",
  }).expect(201);
  const hold = await call("inventory/reserve", {
    ...stock,
    quantity: "1",
    expires_at: "2080-01-01T00:00:00Z",
  }).expect(201);
  await call("inventory/release", { id: hold.body.id }).expect(201);
  const lots = await call(
    "inventory/fefo?warehouse_id=" +
      stock.warehouse_id +
      "&product_id=" +
      key("p1"),
  ).expect(200);
  expect(lots.body[0].batch).toBe(key("b1-1"));
});
test("blocked lots, invalid warehouse", async () => {
  for (const i of [4, 5])
    await call("inventory/reserve", {
      warehouse_id: key("w0"),
      batch_id: key("b" + i + "-1"),
      quantity: "1",
      expires_at: "2080-01-01T00:00:00Z",
    }).expect(409);
  await call("pos/sales", sale(2)).expect(404);
});
test("cash sale, idempotency, allocation, invoice, refund, audit", async () => {
  const k = randomUUID(),
    r = await call("pos/sales", sale(1), k).expect(201);
  expect(r.body.total).toBe("10.00");
  expect((await call("pos/sales", sale(1), k)).body.id).toBe(r.body.id);
  await call("pos/sales", sale(1, "2"), k).expect(409);
  expect(
    (await call("pos/receipt?sale_id=" + r.body.id)).body.receipts,
  ).toHaveLength(1);
  const ret = await call("pos/returns", { sale_id: r.body.id }).expect(201);
  expect(ret.body.refunds[0].amount).toBe("10.00");
  await call("pos/returns", { sale_id: r.body.id }).expect(409);
  expect(
    (
      await read(
        "select outstanding from accounts_receivable where id=$1",
        r.body.id,
      )
    )[0].outstanding,
  ).toBe("0.00");
  expect(
    (await read("select * from audit_logs where entity='pos/sales'")).length,
  ).toBeGreaterThan(0);
});
test("QR is pending only", async () => {
  const s = await call("pos/suspend", sale(1)).expect(201);
  const qr = await call("pos/qr", {
    sale_id: s.body.id,
    reference: "EXAMPLE",
  }).expect(201);
  expect(qr.body.verified).toBe(false);
  await call("pos/checkout", { sale_id: s.body.id }).expect(409);
});
test("wholesale credit and allocation", async () => {
  const customer_id = key("c1");
  await call("credit-limits", { customer_id, amount: "50" }).expect(201);
  const d = await call("wholesale/orders", { ...sale(1), customer_id }).expect(
    201,
  );
  const s = await call("pos/checkout", {
    sale_id: d.body.id,
    credit: true,
  }).expect(201);
  expect(s.body.total).toBe("8.00");
  await call("payments", { sale_id: s.body.id, amount: "9" }).expect(409);
  await call("payments", { sale_id: s.body.id, amount: "8" }).expect(201);
});
test("concurrent POS checkouts cannot oversell", async () => {
  const results = await Promise.all(
    [1, 2].map(() =>
      call("pos/sales", sale(2, "6"), randomUUID(), token, key("br2")),
    ),
  );
  expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(
    (
      await read(
        "select on_hand from inventory_balances where warehouse_id=$1",
        key("w2"),
      )
    )[0].on_hand,
  ).toBe("2.000000");
});
test("dashboard SQL and ledger reconciliation", async () => {
  const totals = (await call("reports/daily?from=2020-01-01&to=2099-01-01"))
    .body;
  const settled = (
    await call("reports/settlements?from=2020-01-01&to=2099-01-01")
  ).body;
  expect(totals.reduce((a, r) => a + Number(r.net), 0)).toBe(
    Number(settled.cash_net),
  );
  for (const report of [
    "daily",
    "monthly",
    "branch",
    "product",
    "profit",
    "purchases",
    "cashiers",
    "customers",
    "wholesale",
    "settlements",
  ])
    await call("reports/" + report + "?from=2020-01-01&to=2099-01-01").expect(
      200,
    );
  for (const report of [
    "receivables",
    "valuation",
    "low-stock",
    "expiry?through=2099-01-01",
  ])
    await call("reports/" + report).expect(200);
  await env.owner.query(
    require("fs").readFileSync("../database/tests/validate.sql", "utf8"),
  );
});
test("restricted item requires pharmacist assigned to the current branch", async () => {
  const b = key("br3"),
    as = (p, d, a = token) => call(p, d, randomUUID(), a, b);
  const draft = (await as("pos/suspend", sale(3)).expect(201)).body;
  const item = { item_id: draft.items[0].id };
  await as("pos/checkout", { sale_id: draft.id }).expect(409);
  await as("medicine/approve", item).expect(404);
  const [{ id }] = await read("select id from roles where code='pharmacist'");
  await as("admin/users", {
    subject: "licensed",
    password: pass,
    role_id: id,
    staff_no: "E21",
    name: "Example",
    branch_id: b,
    license_ref: "FAKE",
  }).expect(201);
  const pharmacist = (await login("licensed")).body.access_token;
  await as("medicine/approve", item, pharmacist).expect(201);
  await as("pos/checkout", { sale_id: draft.id }).expect(201);
});
test("count, recall and cash session", async () => {
  const register = (
    await call("cash/registers", { branch_id: branch, code: "T1" }).expect(201)
  ).body;
  const shift = (
    await call("cash/open", {
      register_id: register.id,
      opening: "10.00",
    }).expect(201)
  ).body;
  const cash = await call("pos/sales", {
    ...sale(1),
    session_id: shift.id,
  }).expect(201);
  await call("pos/returns", {
    sale_id: cash.body.id,
    session_id: shift.id,
  }).expect(201);
  expect(
    (
      await read(
        "select sum(amount) value from cash_movements where session_id=$1",
        shift.id,
      )
    )[0].value,
  ).toBe("0.000000");
  await call("inventory/reservations").expect(200);
  await call("inventory/release-expired", {}).expect(201);
  await call("cash/close", { id: shift.id, counted: "9" }).expect(409);
  const closed = await call("cash/close", {
    id: shift.id,
    counted: "9",
    reason: "short",
  }).expect(201);
  expect(+closed.body.difference).toBe(-1);
  await call("pos/sales", sale(1)).expect(409);
  await call("cash/open", { register_id: register.id, opening: "0" }).expect(
    201,
  );
  await call("inventory/count", {
    warehouse_id: key("w1"),
    batch_id: key("b1-1"),
    counted: "5",
  }).expect(201);
  await call("inventory/recall", {
    batch_id: key("b1-1"),
    reference: "test-recall",
    reason: "test",
  }).expect(201);
  expect(
    (
      await call(
        "inventory/fefo?warehouse_id=" + key("w1") + "&product_id=" + key("p1"),
      )
    ).body.every((l) => l.batch !== key("b1-1")),
  ).toBe(true);
  await env.owner.query(
    require("fs").readFileSync("../database/tests/validate.sql", "utf8"),
  );
});
test("multi-lot transfer and partial line refunds reconcile", async () => {
  const tr = (
    await call("transfers", {
      source_id: key("w0"),
      destination_id: key("w1"),
      batch_id: key("b6-1"),
      quantity: "2",
      additional: [{ batch_id: key("b7-1"), quantity: "3" }],
    }).expect(201)
  ).body;
  for (const action of ["approve", "receive"])
    expect(
      (await call("transfers/" + action, { id: tr.id }).expect(201)).body,
    ).toHaveLength(2);
  const basket = {
    warehouse_id: key("w1"),
    items: [
      { unit_id: key("u6"), quantity: "1" },
      { unit_id: key("u7"), quantity: "1" },
    ],
  };
  await call("pos/sales", { ...basket, expected_total: "1.00" }).expect(409);
  const before = (await call("reports/profit?from=2020-01-01&to=2099-01-01"))
    .body;
  const order = (await call("pos/sales", basket).expect(201)).body;
  const body = { sale_id: order.id, item_ids: [order.items[0].id] };
  const partial = await call("pos/returns", body).expect(201);
  expect(partial.body.refunds[0].amount).toBe("10.00");
  await call("pos/returns", body).expect(409);
  await call("pos/returns", { sale_id: order.id }).expect(201);
  expect(
    (await call("reports/profit?from=2020-01-01&to=2099-01-01")).body,
  ).toEqual({
    ...before,
    quarantine_cost: (Number(before.quarantine_cost) + 10).toFixed(2),
  });
  await env.owner.query(
    require("fs").readFileSync("../database/tests/validate.sql", "utf8"),
  );
});
test("expired suspended checkout and QR provider status", async () => {
  const draft = (await call("pos/suspend", sale(1)).expect(201)).body;
  await read(
    "update sales set created_at=now()-interval '25 hours' where id=$1",
    draft.id,
  );
  await call("pos/checkout", { sale_id: draft.id }).expect(409);
  await call("pos/expire", {}).expect(201);
  const [qr] = await read("select sale_id from api_qr limit 1");
  expect(
    (await call("pos/qr-status?sale_id=" + qr.sale_id).expect(200)).body
      .verified,
  ).toBe(false);
});

test("FEFO across lots, posting day, drawer, quarantine and retry", async () => {
  const w = key("w1");
  for (const n of [1, 2])
    await call("inventory/adjust", {
      warehouse_id: w,
      batch_id: key("b8-" + n),
      direction: "add",
      quantity: n === 1 ? "9" : "3",
      reason: "split lot",
    }).expect(201);
  const draft = (
    await call("pos/suspend", {
      ...sale(1),
      items: [{ unit_id: key("u8"), quantity: "10" }],
    }).expect(201)
  ).body;
  await read(
    "update sales set created_at=(date_trunc('day',now() at time zone 'Asia/Bangkok') at time zone 'Asia/Bangkok')-interval '1 second' where id=$1",
    draft.id,
  );
  const [{ day }] = await read(
    "select (now() at time zone 'Asia/Bangkok')::date::text as day",
  );
  const daily = async () =>
    Number(
      (await call("reports/daily?from=" + day + "&to=" + day).expect(200))
        .body[0]?.net || 0,
    );
  const before = await daily(),
    k = randomUUID(),
    submit = () => call("pos/checkout", { sale_id: draft.id }, k).expect(201);
  const result = (await submit()).body;
  expect((await submit()).body.payment_id).toBe(result.payment_id);
  expect(await daily()).toBe(before + 100);
  expect(
    (
      await read(
        "select quantity from sale_item_batch_allocations where item_id=$1 order by quantity desc",
        draft.items[0].id,
      )
    ).map((r) => +r.quantity),
  ).toEqual([9, 1]);
  expect(
    (
      await read(
        "select description,quantity from invoice_items where invoice_id=$1",
        result.invoice_id,
      )
    )[0],
  ).toMatchObject({ description: "สินค้าสมมติ 8", quantity: "10.000000" });
  await call("pos/returns", { sale_id: draft.id }).expect(201);
  expect(await daily()).toBe(before);
  expect(
    (
      await read(
        "select amount from cash_movements where payment_id=$1",
        result.payment_id,
      )
    )
      .map((x) => +x.amount)
      .sort(),
  ).toEqual([-100, 100]);
  const rows = (await call("inventory/quarantine").expect(200)).body.filter(
    (r) => r.name === "สินค้าสมมติ 8",
  );
  expect(rows).toHaveLength(2);
  const dispose = { id: rows[0].id, reason: "test" };
  await call("inventory/dispose", dispose).expect(201);
  await call("inventory/dispose", dispose).expect(409);
  expect(
    (await call("pos/sales?limit=1&q=" + draft.number).expect(200)).body[0].id,
  ).toBe(draft.id);
  await call("reports/daily?from=2026-01-02&to=2026-01-01").expect(400);
});
test("stock count approval rejects changed balances and duplicates", async () => {
  const stock = { warehouse_id: key("w1"), batch_id: key("b10-2") };
  await call("inventory/adjust", {
    ...stock,
    direction: "add",
    quantity: "1",
    reason: "count test",
  }).expect(201);
  const count = async () => ({
    id: (await call("inventory/count", { ...stock, counted: "4" }).expect(201))
      .body.count_id,
    reason: "review",
  });
  const stale = await count();
  await call("inventory/adjust", {
    ...stock,
    direction: "add",
    quantity: "1",
    reason: "new stock",
  }).expect(201);
  await call("inventory/approve-count", stale).expect(409);
  const current = await count();
  await call("inventory/approve-count", current).expect(201);
  await call("inventory/approve-count", current).expect(409);
  expect(
    (await call("inventory/counts").expect(200)).body.find(
      (x) => x.id === current.id,
    ).approved_by,
  ).toBeTruthy();
});
test("inclusive tax rounding and precise cost per base unit", async () => {
  const { inclusiveTax } = require("../dist/sales");
  const Decimal = require("decimal.js");
  expect(inclusiveTax(new Decimal("107"), "7")).toBe("7.00");
  const unit = (
    await call("units", {
      product_id: key("p9"),
      unit: "case30",
      factor: "30",
    }).expect(201)
  ).body;
  const po = (
    await call("purchases", {
      supplier_id: key("v1"),
      warehouse_id: key("w1"),
      items: [{ unit_id: unit.id, quantity: "1", unit_price: "100" }],
    }).expect(201)
  ).body;
  await call("purchases/approve", { id: po.id }).expect(201);
  const r = (
    await call("purchases/receive", {
      line_id: po.items[0].id,
      lot: "case30",
      quantity: "30",
      expires_on: "2090-01-01",
    }).expect(201)
  ).body;
  expect(new Decimal(r.cost).times(30).toFixed(2)).toBe("100.00");
});
test("scheduled expiry rechecks grants and releases once", async () => {
  const { sweep } = require("../dist/scheduler");
  const [{ id: user }] = await read(
    "select id from users where subject='demo-1'",
  );
  const hold = (
    await call("inventory/reserve", {
      warehouse_id: key("w1"),
      batch_id: key("b8-2"),
      quantity: "1",
      expires_at: new Date(Date.now() + 1100).toISOString(),
    }).expect(201)
  ).body;
  await read("select pg_sleep(1.2)");
  await Promise.all([
    sweep(db, { org, user, branch }),
    sweep(db, { org, user, branch }),
  ]);
  expect(
    await read(
      "select id from inventory_movements where reservation_id=$1 and action='release'",
      hold.id,
    ),
  ).toHaveLength(1);
  await env.owner.query(
    require("fs").readFileSync("../database/tests/validate.sql", "utf8"),
  );
});

test("tax snapshots follow discounted lines and reverse on credit notes", async () => {
  await read("update products set tax_rate=7 where id=$1", key("p8"));
  const sold = (
    await call("pos/sales", {
      ...sale(1),
      items: [{ unit_id: key("u8"), quantity: "1", discount: "1" }],
    }).expect(201)
  ).body;
  await read("update products set tax_rate=0 where id=$1", key("p8"));
  const receipt = (await call("pos/receipt?sale_id=" + sold.id).expect(200))
    .body;
  expect(receipt.items[0].tax).toBe("0.59");
  const ret = (await call("pos/returns", { sale_id: sold.id }).expect(201))
    .body;
  const [{ number }] = await read(
    "select number from credit_notes where return_id=$1",
    ret.id,
  );
  const report = (
    await call("reports/tax?from=2020-01-01&to=2099-01-01").expect(200)
  ).body;
  expect(report.find((r) => r.number === number).tax).toBe("-0.59");
  expect(report.find((r) => r.number === receipt.invoice.number).tax).toBe(
    "0.59",
  );
});

test("scan exact unit and import rollback preserve leading zeros", async () => {
  const data = {
    sku: "MOB-01",
    name: "Mobile",
    barcode: "00004567",
    category_id: key("other"),
    base_unit: "piece",
  };
  await call("products/import", {
    items: [data, { ...data, sku: "MOB-02" }],
  }).expect(409);
  expect(
    (await call("products?barcode=00004567").expect(200)).body,
  ).toHaveLength(0);
  const k = randomUUID();
  for (let i = 0; i < 2; i++)
    await call("products/import", { items: [data] }, k).expect(201);
  const [p] = (await call("products?barcode=00004567").expect(200)).body;
  expect(
    (await call("products/barcode?barcode=00004567").expect(200)).body.id,
  ).toBe(p.id);
  expect(
    (await call("products/barcode?barcode=BOX-1").expect(200)).body.factor,
  ).toBe("10.000000");
});
test("request, partial transfer, retry and cancellation", async () => {
  const request = (
    await call("inventory/requests", {
      warehouse_id: key("w1"),
      product_id: key("p20"),
      quantity: "12",
      reason: "test",
    }).expect(201)
  ).body;
  const { id } = (
    await call("inventory/request-transfer", { id: request.id }).expect(201)
  ).body;
  await call("transfers/approve", { id }).expect(201);
  await call("transfers/cancel", { id, reason: "test" }).expect(409);
  const [parcel] = (await call("transfers/lines?id=" + id).expect(200)).body;
  const body = { id, allocation_id: parcel.id, quantity: "7" },
    k = randomUUID();
  for (let i = 0; i < 2; i++)
    await call("transfers/receive", body, k).expect(201);
  await call("transfers/receive", body).expect(409);
  expect(+(await call("transfers/lines?id=" + id)).body[0].remaining).toBe(5);
  await call("transfers/loss", {
    id,
    allocation_id: parcel.id,
    quantity: "6",
    reason: "test",
  }).expect(409);
  await call("transfers/loss", {
    id,
    allocation_id: parcel.id,
    quantity: "2",
    reason: "test",
  }).expect(201);
  expect(+(await call("transfers/lines?id=" + id)).body[0].remaining).toBe(3);
  await call("transfers/receive", { id }).expect(201);
  await call("transfers/receive", { id }).expect(409);
  const tr = (
    await call("transfers", {
      source_id: key("w0"),
      destination_id: key("w1"),
      batch_id: key("b20-1"),
      quantity: "2",
    }).expect(201)
  ).body;
  await call("transfers/cancel", { id: tr.id, reason: "test" }).expect(201);
  await call("transfers/approve", { id: tr.id }).expect(409);
});
test("purchase request, mobile receipt barcode check and concurrent vendor settlement", async () => {
  const req = (
    await call("purchases/requests", {
      warehouse_id: key("w1"),
      unit_id: key("u21"),
      quantity: "12",
      reason: "test",
    }).expect(201)
  ).body;
  const po = (
    await call("purchases/request-order", {
      id: req.id,
      supplier_id: key("v1"),
      unit_price: "5",
    }).expect(201)
  ).body;
  await call("purchases/approve", { id: po.id }).expect(201);
  const [line] = (await call("purchases/lines?purchase_id=" + po.id)).body;
  const item = {
    line_id: line.id,
    quantity: "10",
    expires_on: "2080-01-01",
    lot: "mobile",
  };
  await call("purchases/receive", { ...item, barcode: "BOX-20" }).expect(404);
  const k = randomUUID();
  for (let i = 0; i < 2; i++)
    await call("purchases/receive", { ...item, barcode: "BOX-21" }, k).expect(
      201,
    );
  const invoice = {
    purchase_id: po.id,
    number: "TEST-01",
    total: "50",
    due_on: "2030-02-01",
  };
  await call("payables", { ...invoice, total: "60" }).expect(409);
  const ap = (await call("payables", invoice).expect(201)).body;
  const responses = await Promise.all(
    ["a", "b"].map((reference) =>
      call("payables/payments", { invoice_id: ap.id, amount: "30", reference }),
    ),
  );
  expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(
    +(await call("payables?q=TEST-01").expect(200)).body[0].outstanding,
  ).toBe(20);
  const [received] = await read(
    "select id from goods_receipt_items where line_id=$1",
    line.id,
  );
  await call("purchases/return", {
    received_id: received.id,
    quantity: "1",
  }).expect(409);
  await call("purchases/return", {
    received_id: received.id,
    quantity: "1",
    invoice_number: "TEST-01",
    reference: "CR01",
  }).expect(201);
  expect(+(await call("payables?q=TEST-01")).body[0].outstanding).toBe(15);
});
test("branch operating expenses, internal reports and delivery totals", async () => {
  const range = "?from=2020-01-01&to=2099-01-01";
  const total = async () =>
    Number(
      (await call("reports/operations" + range).expect(200)).body
        .operating_result,
    );
  const before = await total();
  await call("finance/entries", {
    kind: "expense",
    category: "test",
    amount: "20",
    reason: "test",
  }).expect(201);
  expect(await total()).toBe(before - 20);
  for (const p of [
    "hourly",
    "margin",
    "overview",
    "recalls",
    "khay10",
    "khay11",
    "khay13",
  ])
    await call("reports/" + p + range).expect(200);
  const [line] = (await call("wholesale/picking").expect(200)).body;
  const part = { item_id: line.id, quantity: "0.5", reference: "sent" };
  await call("wholesale/deliveries", part).expect(201);
  await call("wholesale/deliveries", {
    ...part,
    quantity: line.quantity,
    reference: "excess",
  }).expect(409);
  await env.owner.query(
    require("fs").readFileSync("../database/tests/validate.sql", "utf8"),
  );
});

test("one customer payment settles two bills, refund stays linked", async () => {
  const customer_id = key("c1"),
    bills = [];
  for (let n = 0; n < 2; n++) {
    const draft = (
      await call("wholesale/orders", {
        warehouse_id: key("w1"),
        customer_id,
        items: [{ unit_id: key("u20"), quantity: "1" }],
      }).expect(201)
    ).body;
    await call("pos/checkout", { sale_id: draft.id, credit: true }).expect(201);
    bills.push(draft.id);
  }
  await call("reports/slow").expect(200);
  await call("reports/aging").expect(200);
  const result = (
    await call("payments/customer", { customer_id, amount: "16" }).expect(201)
  ).body;
  expect(result.allocations).toHaveLength(2);
  for (const sale_id of bills)
    await call("pos/returns", { sale_id }).expect(201);
  expect(
    (
      await read(
        "select sum(amount) n from refunds where payment_id=$1",
        result.payment_id,
      )
    )[0].n,
  ).toBe("16.00");
});
test("smart manufacturer barcode registration, replay, alternate unit and branch scope", async () => {
  // Rehearse the narrow grant on this disposable cluster, not an existing DB.
  await env.owner.query(
    "REVOKE INSERT(org_id,product_id,uri) ON pharma.product_images FROM pharma_api",
  );
  const barcode = "4066447835229";
  const jpeg =
    "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==";
  const path = "products/scan?type=ean13&barcode=";
  expect((await call(path + barcode).expect(200)).body.found).toBe(false);
  await call(path + "4066447835228").expect(400);
  const body = {
    barcode,
    type: "ean13",
    sku: "MIVOLIS-DEV",
    name: "Mivolis Narbenpflege",
    category_id: key("other"),
    base_unit: "tube",
    medicine: false,
    metadata: {
      brand: "Mivolis",
      country_of_origin: "Germany",
      package_size: "30 ml",
    },
    photos: [{ side: "front", jpeg }],
  };
  const reqKey = randomUUID();
  await call("products/scan-register", body, reqKey).expect(503);
  expect((await call(path + barcode).expect(200)).body.found).toBe(false);
  await env.owner.query(
    require("fs").readFileSync("deploy/local-product-images-grant.sql", "utf8"),
  );

  const created = (
    await call("products/scan-register", body, reqKey).expect(201)
  ).body;
  expect(
    (await call("products/scan-register", body, reqKey).expect(201)).body.id,
  ).toBe(created.id);
  await call("products/scan-register", { ...body, sku: "MIVOLIS-DUP" }).expect(
    409,
  );
  const result = (await call(path + barcode).expect(200)).body;
  expect(result.product.id).toBe(created.id);
  expect(result.attributes).toEqual(
    expect.arrayContaining([{ attribute: "brand", value: "Mivolis" }]),
  );
  expect(result.stock).toEqual([]);
  const detail = (await call("products/detail?id=" + created.id).expect(200))
    .body;
  expect(detail.attributes).toEqual(result.attributes);
  expect(detail.images).toEqual([
    expect.objectContaining({
      uri: "data:image/jpeg;base64," + jpeg,
      side: "image_front",
    }),
  ]);
  await call("products/scan-register", {
    ...body,
    sku: "BAD-PHOTO",
    photos: [{ side: "front", jpeg: "AAAA" }],
  }).expect(400);
  const alt = (
    await call("units", {
      product_id: created.id,
      unit: "box",
      factor: "6",
    }).expect(201)
  ).body;
  await call("barcodes", { unit_id: alt.id, barcode: "012345678905" }).expect(
    201,
  );
  const scan = (
    await call("products/scan?type=upc_a&barcode=012345678905").expect(200)
  ).body;
  expect(scan.product.id).toBe(created.id);
  expect(Number(scan.product.factor)).toBe(6);
  expect(scan.barcode).toBe("012345678905");
  const limited = (await login("limited")).body.access_token;
  await call(
    "products/scan-register",
    { ...body, sku: "DENIED" },
    randomUUID(),
    limited,
  ).expect(403);
  await call(
    path + barcode,
    undefined,
    randomUUID(),
    limited,
    key("br2"),
  ).expect(403);
  const [{ barcode: seedCode }] = await read(
    "select b.barcode from product_barcodes b join product_units u on u.id=b.unit_id where u.product_id=$1 limit 1",
    key("p1"),
  );
  const seed = (
    await call("products/scan?barcode=" + encodeURIComponent(seedCode)).expect(
      200,
    )
  ).body;
  expect(seed.found).toBe(true);
  expect(seed.stock.length).toBeGreaterThan(0);
  expect(seed.stock.every((s) => s.branch_id === branch)).toBe(true);
  const isolated = await require("../dist/core").transaction(
    db,
    randomUUID(),
    (t) => t.rows("select * from product_barcodes where barcode=$1", barcode),
  );
  expect(isolated).toEqual([]);
  await call("products/recognize", { photos: [] }).expect(400);
  const savedKey = process.env.OPENAI_API_KEY,
    savedModel = process.env.PHARMA_VISION_MODEL;
  try {
    delete process.env.OPENAI_API_KEY;
    delete process.env.PHARMA_VISION_MODEL;
    await call("products/recognize", {
      photos: [{ side: "front", jpeg }],
    }).expect(503);
    process.env.OPENAI_API_KEY = "mock-test-only";
    process.env.PHARMA_VISION_MODEL = "mock-test-only";
    const suggestions = Object.fromEntries(
      [
        "name",
        "brand",
        "barcode",
        "category",
        "manufacturer",
        "country_of_origin",
        "package_size",
        "ingredients",
        "usage",
        "warnings",
        "lot",
        "expiry",
      ].map((k) => [k, null]),
    );
    suggestions.name = "Mivolis Narbenpflege";
    suggestions.barcode = barcode;
    const mock = jest.spyOn(global, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({
        status: "completed",
        output: [
          {
            content: [
              { type: "output_text", text: JSON.stringify(suggestions) },
            ],
          },
        ],
      }),
    });
    try {
      const ai = (
        await call("products/recognize", {
          photos: [{ side: "front", jpeg }],
        }).expect(201)
      ).body;
      expect(ai.requires_review).toBe(true);
      expect(ai.suggestions.expiry).toBe(null);
      expect(mock).toHaveBeenCalledTimes(1);
    } finally {
      mock.mockRestore();
    }
  } finally {
    if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedKey;
    if (savedModel === undefined) delete process.env.PHARMA_VISION_MODEL;
    else process.env.PHARMA_VISION_MODEL = savedModel;
  }
});
test("barcode checksum and supported symbologies", () => {
  const { validBarcode } = require("../dist/barcode");
  expect(validBarcode("4066447835229", "ean13")).toBe(true);
  expect(validBarcode("96385074", "ean8")).toBe(true);
  expect(validBarcode("012345678905", "upc_a")).toBe(true);
  expect(validBarcode("04252614", "upc_e")).toBe(true);
  expect(validBarcode("ABC-001", "code39")).toBe(true);
  expect(validBarcode("abc", "code39")).toBe(false);
  expect(validBarcode("ABC123", "code128")).toBe(true);
  expect(validBarcode("ABC123", "qr")).toBe(true);
  expect(validBarcode("ABC123", "datamatrix")).toBe(true);
  expect(validBarcode("4066447835228", "ean13")).toBe(false);
});

test("change password revokes existing sessions", async () => {
  const password = randomBytes(18).toString("hex");
  await call("auth/password", { current_password: password, password }).expect(
    403,
  );
  await call("auth/password", { current_password: pass, password }).expect(201);
  await call("auth/me").expect(401);
  await api
    .post("/api/v1/auth/login")
    .send({ subject: "demo-1", org_id: org, password })
    .expect(201);
});
