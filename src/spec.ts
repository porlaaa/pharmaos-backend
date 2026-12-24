import { Pool } from "pg";
import { writeFileSync } from "node:fs";
import { buildApp } from "./app";
import { routes } from "./core";
type Input = {
  type?: string;
  enum?: string[];
  items?: Input;
  required?: string[];
  properties?: Record<string, Input>;
};
function sample(s: Input, k = ""): unknown {
  if (s.type === "array") return [sample(s.items ?? {}, k)];
  if (s.type === "object")
    return Object.fromEntries(
      (s.required ?? []).map((name) => [
        name,
        sample(s.properties?.[name] ?? {}, name),
      ]),
    );
  if (s.type === "boolean") return false;
  if (s.enum) return s.enum[0];
  return "{{" + k + "}}";
}
async function generate() {
  const db = new Pool();
  const { app, spec } = await buildApp(db);
  const save = (name: string, obj: unknown) =>
    writeFileSync(name, JSON.stringify(obj, null, 2) + "\n");
  save("openapi.json", spec);
  const item = routes.map((r) => {
    const path = "/api/v1/" + r.path;
    const method = r.method.toUpperCase();
    const op = spec.paths[path][r.method]!;
    const header = [{ key: "Content-Type", value: "application/json" }];
    if (r.scope !== "public")
      header.push(
        { key: "Authorization", value: "Bearer {{access_token}}" },
        { key: "X-Branch-Id", value: "{{branch_id}}" },
      );
    if (method !== "GET")
      header.push({ key: "Idempotency-Key", value: "{{$guid}}" });
    const inputs = ((
      op.requestBody as
        | { content?: Record<string, { schema: { properties?: object } }> }
        | undefined
    )?.content?.["application/json"].schema ?? {}) as Input;
    const body =
      method === "GET"
        ? undefined
        : {
            mode: "raw",
            raw: JSON.stringify(sample(inputs), null, 2),
          };
    const query = (op.parameters ?? []).flatMap((p) =>
      "in" in p && p.in === "query" && p.required
        ? [p.name + "={{" + p.name + "}}"]
        : [],
    );
    return {
      name: method + " " + r.path,
      request: {
        method,
        header,
        url: "{{base}}" + path + (query.length ? "?" + query.join("&") : ""),
        body,
      },
    };
  });
  const health = ["live", "ready"].map((name) => ({
    name: "health " + name,
    request: { method: "GET", url: "{{base}}/api/v1/health/" + name },
  }));
  save("pharmaos.postman_collection.json", {
    info: {
      name: "PharmaOS development",
      schema:
        "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
    },
    variable: [{ key: "base", value: "http://127.0.0.1:3000" }],
    item: [...health, ...item],
  });
  const lines = [
    "# REST API v1",
    "",
    "ใช้ base URL http://127.0.0.1:3000/api/v1 และ Swagger ที่ /docs เฉพาะ development ข้อมูลด้านล่างสร้างจาก route ที่ใช้งานจริง จำนวนเงินและจำนวนสินค้าเป็น decimal string วันที่ใช้ YYYY-MM-DD เวลาใช้ ISO UTC",
    "",
    "ส่ง Authorization Bearer และ X-Branch-Id สำหรับธุรกิจ ทุกคำสั่งแก้ไขนอก auth ต้องมี Idempotency-Key ยาว 8–100 ตัวอักษร GET ใช้ query ส่วน POST, PATCH, DELETE ใช้ JSON รวมถึง DELETE products ที่ต้องส่ง id ใน body ข้อมูลที่แสดงเป็นชื่อ field บังคับ ดูตัวเลือกและ nested items ใน [OpenAPI](../openapi.json)",
    "",
    "400 ข้อมูลผิดรูปแบบ · 401 ต้องเข้าสู่ระบบ · 403 สิทธิ์ไม่พอ · 404 ไม่พบรายการที่เข้าถึงได้ · 409 ขัดกับกฎหรือคีย์ซ้ำ · 429 เกินจำนวนคำขอ",
    "",
    "| Method | Path | Scope | Required inputs |",
    "|---|---|---|---|",
    "| GET | health/live | public | |",
    "| GET | health/ready | public | |",
  ];
  for (const r of routes) {
    const input = r.input.toJSONSchema({
      io: "input",
      unrepresentable: "any",
    }) as Input;
    lines.push(
      "| " +
        r.method.toUpperCase() +
        " | " +
        r.path +
        " | " +
        r.scope +
        " | " +
        (input.required ?? []).join(", ") +
        " |",
    );
  }
  writeFileSync("docs/api-reference.md", lines.join("\n") + "\n");
  await app.close();
  await db.end();
}
generate();
