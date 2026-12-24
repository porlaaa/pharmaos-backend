import { Pool, PoolClient, types } from "pg";
import { readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { HttpException } from "@nestjs/common";
import { z } from "zod";
import Decimal from "decimal.js";

Decimal.set({ precision: 48 });
types.setTypeParser(1082, (x) => x);
export const id = z.guid(),
  str = z.string().trim().min(1).max(160),
  qty = z
    .string()
    .regex(/^\d{1,10}(\.\d{1,6})?$/)
    .refine((x) => new Decimal(x).gt(0)),
  money = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/),
  date = z.iso.date();
export const fail = (message: string, status = 409): never => {
  throw new HttpException(message, status);
};
export const digest = (x: string) =>
  createHash("sha256").update(x).digest("hex");
export const uid = () => randomUUID();
export function pool() {
  const e = process.env,
    host = e.PGHOST || "127.0.0.1";
  const local =
    ["localhost", "127.0.0.1", "db"].includes(host) &&
    e.NODE_ENV !== "production";
  if (
    !e.PGPASSWORD ||
    !e.PGDATABASE ||
    !e.PGUSER ||
    !e.JWT_SECRET ||
    Buffer.byteLength(e.JWT_SECRET) < 32
  )
    throw Error("Missing database config or JWT secret");
  const db = new Pool({
    host,
    port: Number(e.PGPORT || 5432),
    user: e.PGUSER,
    password: e.PGPASSWORD,
    database: e.PGDATABASE,
    max: 8,
    connectionTimeoutMillis: 4000,
    ssl: local
      ? false
      : {
          ca: readFileSync(e.PGSSLROOTCERT!, "utf8"),
          rejectUnauthorized: true,
          servername: host,
        },
    options:
      "-c search_path=pharma,pg_catalog -c timezone=Asia/Bangkok -c statement_timeout=12000 -c lock_timeout=4000",
  });
  db.on("error", () => console.error('{"event":"pool_error"}'));
  return db;
}
export type Row = Record<string, string>;
export class Tx {
  user = "";
  employee = "";
  branch = "";
  permissions = new Set<string>();
  constructor(
    public c: PoolClient,
    public org: string,
  ) {}
  async rows(sql: string, ...params: unknown[]): Promise<Row[]> {
    return (await this.c.query(sql, params)).rows;
  }
  async one(sql: string, ...params: unknown[]) {
    return (await this.rows(sql, ...params))[0] ?? fail("not_found", 404);
  }
  async insert(table: string, fields: Record<string, unknown>) {
    const data = { org_id: this.org, ...fields };
    return this.one(
      "INSERT INTO " +
        table +
        " (" +
        Object.keys(data).join(",") +
        ") VALUES (" +
        Object.keys(data)
          .map((_, i) => "$" + (i + 1))
          .join(",") +
        ") RETURNING *",
      ...Object.values(data),
    );
  }
  async audit(action: string, entity: string, key: string) {
    await this.insert("audit_logs", {
      actor_id: this.user,
      action,
      entity,
      entity_id: key,
    });
  }
  can(code: string) {
    return this.permissions.has("*") || this.permissions.has(code);
  }
  require(code: string) {
    if (!this.can(code)) fail("forbidden", 403);
  }
  async move(
    kind: string,
    field: string,
    source: string,
    w: string,
    b: string,
    quantity: string,
    arrival?: string,
  ) {
    const event = await this.insert("inventory_transactions", {
      actor_id: this.user,
      kind,
      request_key: kind + ":" + (arrival ?? source),
    });
    return this.insert("inventory_movements", {
      event_id: event.id,
      arrival_id: arrival,
      warehouse_id: w,
      batch_id: b,
      quantity,
      [field + "_id"]: source,
    });
  }
}
export async function transaction<T>(
  db: Pool,
  org: string,
  fn: (t: Tx) => Promise<T>,
): Promise<T> {
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    await c.query(
      "SELECT set_config('app.org',$1,true),set_config('app.all_branches','off',true)",
      [org],
    );
    const result = await fn(new Tx(c, org));
    await c.query("COMMIT");
    return result;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}
export type Route = {
  method: "get" | "post" | "patch" | "delete";
  path: string;
  scope: string;
  input: z.ZodType;
  run: (t: Tx, data: never) => Promise<unknown>;
};
export const routes: Route[] = [];
export function route<S extends z.ZodRawShape>(
  method: Route["method"],
  path: string,
  scope: string,
  shape: S,
  run: (t: Tx, data: z.output<z.ZodObject<S>>) => Promise<unknown>,
) {
  routes.push({ method, path, scope, input: z.strictObject(shape), run });
}
export const get = <S extends z.ZodRawShape>(
  path: string,
  scope: string,
  shape: S,
  run: (t: Tx, data: z.output<z.ZodObject<S>>) => Promise<unknown>,
) => route("get", path, scope, shape, run);
export const post = <S extends z.ZodRawShape>(
  path: string,
  scope: string,
  shape: S,
  run: (t: Tx, data: z.output<z.ZodObject<S>>) => Promise<unknown>,
) => route("post", path, scope, shape, run);
export const page = {
  q: str.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
  offset: z.coerce.number().int().nonnegative().default(0),
};
export function list(
  t: Tx,
  sql: string,
  d: { q?: string; limit: number; offset: number },
  order = "r.created_at desc,r.id",
  params: string[] = [],
) {
  const i = params.length;
  return t.rows(
    `select r.* from (${sql}) r where ($${i + 1}::text is null or strpos(lower(r::text),lower($${i + 1}))>0) order by ${order} limit $${i + 2} offset $${i + 3}`,
    ...params,
    d.q,
    d.limit,
    d.offset,
  );
}
export function resource<S extends z.ZodRawShape>(
  path: string,
  table: string,
  scope: string,
  shape: S,
) {
  get(path, scope, page, (t, d) => list(t, "select * from " + table, d));
  post(path, scope, shape, (t, d) => t.insert(table, d));
}
