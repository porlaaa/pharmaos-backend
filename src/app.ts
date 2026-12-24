import "reflect-metadata";
import {
  Controller,
  Module,
  Get,
  Post,
  Patch,
  Delete,
  Req,
  ArgumentsHost,
  ExceptionFilter,
  HttpException,
  Catch,
  Type,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import {
  ApiOperation,
  ApiBearerAuth,
  ApiBody,
  ApiHeader,
  ApiQuery,
  DocumentBuilder,
  SwaggerModule,
} from "@nestjs/swagger";
import type { Request, Response } from "express";
import { z } from "zod";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { Pool } from "pg";
import { createHmac } from "node:crypto";
import { routes, Route, id, transaction, fail } from "./core";
import { authorize, verify } from "./auth";
import "./sales";
import "./purchase";
import "./reports";
import "./workspace";
import "./operations";

@Catch()
class Filter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    const code = (err as { code?: string })?.code;
    if (err instanceof z.ZodError)
      return res.status(400).json({
        error: "invalid_input",
        fields: err.issues.map((i) => i.path),
      });
    if (err instanceof HttpException)
      return res.status(err.getStatus()).json({ error: err.message });
    if (
      code &&
      [
        "23505",
        "23503",
        "23514",
        "P0001",
        "P0002",
        "40001",
        "40P01",
        "55P03",
        "22003",
        "22008",
        "22007",
      ].includes(code)
    )
      return res.status(409).json({
        error: code === "23505" ? "duplicate" : "business_rule",
        code,
      });
    console.error(
      JSON.stringify({ event: "request_failed", code: code ?? "internal" }),
    );
    return res.status(500).json({ error: "internal" });
  }
}
function endpoint(r: Route, db: Pool) {
  const write = r.method !== "get",
    open = r.scope === "public",
    keyed = write && !open && r.path !== "auth/logout";
  const schema = z.toJSONSchema(r.input, {
    io: "input",
    unrepresentable: "any",
  });
  const action = { get: Get, post: Post, patch: Patch, delete: Delete }[
    r.method
  ];
  @Controller()
  class Endpoint {
    @action(r.path)
    @ApiOperation({
      operationId: r.method + "_" + r.path.replaceAll("/", "_"),
      summary: r.scope + " | " + r.path,
      tags: [r.path.split("/")[0]],
    })
    async handle(@Req() req: Request) {
      const input = r.input.parse(write ? req.body : req.query) as Record<
        string,
        unknown
      >;
      if (
        r.path.startsWith("reports/") &&
        typeof input.from === "string" &&
        typeof input.to === "string" &&
        input.from > input.to
      )
        fail("invalid_date_range", 400);
      const claims = open ? undefined : verify(req.header("authorization"));
      const org = id.parse(claims?.org ?? input.org_id);
      const key = keyed
        ? z
            .string()
            .regex(/^[\w.-]{8,100}$/)
            .parse(req.header("idempotency-key"))
        : "";
      return transaction(db, org, async (t) => {
        if (claims)
          await authorize(
            t,
            claims,
            r.scope === "self" ? "" : id.parse(req.header("x-branch-id")),
            r.scope,
          );
        if (r.path.startsWith("payables") && t.can("central"))
          await t.rows("select set_config('app.all_branches','on',true)");
        if (keyed) {
          const fingerprint = createHmac("sha256", process.env.JWT_SECRET!)
            .update(JSON.stringify([r.method, r.path, t.user, t.branch, input]))
            .digest("hex");
          const created = await t.rows(
            "insert into api_requests(org_id,user_id,branch_id,key,digest) values($1,$2,$3,$4,$5) on conflict do nothing returning key",
            org,
            t.user,
            t.branch,
            key,
            fingerprint,
          );
          if (!created.length) {
            const old = await t.one(
              "select digest,result from api_requests where key=$1",
              key,
            );
            if (old.digest !== fingerprint) fail("idempotency_conflict");
            return old.result;
          }
        }
        const data = await r.run(t, input as never);
        if (write && !open) await t.audit(r.method, r.path, t.user);
        if (keyed)
          await t.rows(
            "update api_requests set result=$1::jsonb where key=$2",
            JSON.stringify(data),
            key,
          );
        return data;
      });
    }
  }
  const method = Endpoint.prototype,
    desc = Object.getOwnPropertyDescriptor(method, "handle")!;
  if (!open) ApiBearerAuth()(Endpoint);
  if (!open && r.scope !== "self")
    ApiHeader({ name: "X-Branch-Id", required: true })(Endpoint);
  if (keyed) ApiHeader({ name: "Idempotency-Key", required: true })(Endpoint);
  if (write) ApiBody({ schema: schema as never })(method, "handle", desc);
  else
    for (const [name, field] of Object.entries(schema.properties ?? {}))
      ApiQuery({
        name,
        required: schema.required?.includes(name) ?? false,
        schema: field as never,
      })(method, "handle", desc);
  return Endpoint;
}
export async function buildApp(db: Pool) {
  @Controller("health")
  class Health {
    @Get("live") live() {
      return { status: "ok" };
    }
    @Get("ready") async ready() {
      const r = await db.query(
        "select to_regclass('pharma.api_requests') is not null and current_user='pharma_api' and not rolsuper and not rolbypassrls ok from pg_roles where rolname=current_user",
      );
      if (!r.rows[0]?.ok) fail("not_ready", 503);
      return { status: "ready" };
    }
  }
  const groups = new Map<string, Type[]>();
  for (const r of routes) {
    const group = r.path.split("/")[0];
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(endpoint(r, db));
  }
  const modules = Array.from(groups.values(), (controllers) => {
    @Module({ controllers })
    class Domain {}
    return Domain;
  });
  @Module({ imports: modules, controllers: [Health] })
  class Root {}
  const app = await NestFactory.create(Root, {
    logger: false,
    abortOnError: false,
  });
  app.setGlobalPrefix("api/v1");
  app.useGlobalFilters(new Filter());
  app.use(
    helmet({
      contentSecurityPolicy:
        process.env.NODE_ENV === "production" ? undefined : false,
    }),
  );
  app.enableCors({
    origin: process.env.CORS_ORIGIN || "http://localhost:5173",
  });
  app.use((req: Request, res: Response, next: () => void) => {
    const start = Date.now();
    res.setHeader("Cache-Control", "no-store");
    res.on("finish", () => {
      if (process.env.NODE_ENV !== "test")
        console.log(
          JSON.stringify({
            method: req.method,
            route: req.route?.path,
            status: res.statusCode,
            ms: Date.now() - start,
          }),
        );
    });
    next();
  });
  app.use(rateLimit({ windowMs: 60000, limit: 240 }));
  app.use("/api/v1/auth", rateLimit({ windowMs: 60000, limit: 20 }));
  const spec = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle("PharmaOS")
      .setVersion("1.0")
      .addBearerAuth()
      .build(),
  );
  spec.openapi = "3.1.0";
  if (process.env.NODE_ENV !== "production")
    SwaggerModule.setup("docs", app, spec);
  await app.init();
  return { app, spec };
}
