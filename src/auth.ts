import { page, list } from "./core";
import { JwtService } from "@nestjs/jwt";
import { randomBytes } from "node:crypto";
import { compare, hash } from "bcryptjs";
import { z } from "zod";
import { Tx, digest, fail, get, post, resource, id, str } from "./core";

const jwt = new JwtService();
const password = z
  .string()
  .min(12)
  .refine((s) => Buffer.byteLength(s) <= 72);
const secret = () => process.env.JWT_SECRET!;
const options = { issuer: "pharmaos", audience: "pharmaos-api" };
const denied = () => fail("invalid_credentials", 401);
async function session(t: Tx, user: string) {
  const token = randomBytes(48).toString("base64url");
  const s = await t.insert("user_sessions", {
    user_id: user,
    token_digest: digest(token),
    expires_at: new Date(Date.now() + 7 * 86400000),
  });
  t.user = user;
  await t.audit("session.open", "user_sessions", s.id);
  return {
    access_token: jwt.sign(
      { org: t.org, sub: user, sid: s.id },
      { ...options, secret: secret(), algorithm: "HS256", expiresIn: "15m" },
    ),
    refresh_token: token,
    expires_in: 900,
  };
}
post(
  "auth/login",
  "public",
  { org_id: id, subject: str, password },
  async (t, d) => {
    const [u] = await t.rows(
      "select u.id,p.hash from users u join api_passwords p on p.user_id=u.id where subject=$1 and archived_at is null",
      d.subject,
    );
    const ok = await compare(
      d.password,
      u?.hash ?? "$2b$12$.....................................................",
    );
    if (!ok || !u) return denied();
    return session(t, u.id);
  },
);
post(
  "auth/refresh",
  "public",
  { org_id: id, refresh_token: z.string().length(64) },
  async (t, d) => {
    const [s] = await t.rows(
      "update user_sessions set revoked_at=now() where token_digest=$1 and revoked_at is null and expires_at>now() and exists(select from users u where u.id=user_id and archived_at is null) returning user_id",
      digest(d.refresh_token),
    );
    if (!s) return denied();
    return session(t, s.user_id);
  },
);
export function verify(token?: string) {
  if (!token?.startsWith("Bearer ")) return denied();
  try {
    return jwt.verify<{ org: string; sub: string; sid: string }>(
      token.slice(7),
      { ...options, secret: secret(), algorithms: ["HS256"] },
    );
  } catch {
    return denied();
  }
}
export async function authorize(
  t: Tx,
  claims: ReturnType<typeof verify>,
  branch: string,
  scope: string,
) {
  const [e] = await t.rows(
    `select e.id from users u join employees e on e.user_id=u.id join user_sessions s on s.user_id=u.id where u.id=$1 and s.id=$2 and s.revoked_at is null and s.expires_at>now() and e.archived_at is null and u.archived_at is null`,
    claims.sub,
    claims.sid,
  );
  if (!e) return denied();
  return authorizeActor(t, claims.sub, e.id, branch, scope);
}
export async function authorizeActor(
  t: Tx,
  user: string,
  employee: string,
  branch: string,
  scope: string,
) {
  const e = { id: employee };
  t.user = user;
  t.employee = e.id;
  t.branch = branch;
  const grants = await t.rows(
    `select r.code role,p.code from user_roles ur join roles r on r.id=ur.role_id left join role_permissions rp on rp.role_id=r.id left join permissions p on p.id=rp.permission_id where ur.user_id=$1`,
    t.user,
  );
  for (const g of grants)
    t.permissions.add(g.role === "administrator" ? "*" : g.code);
  if (scope !== "self") t.require(scope);
  if (
    scope !== "self" &&
    !(
      await t.rows(
        "select 1 from employee_branch_assignments where employee_id=$1 and branch_id=$2",
        e.id,
        branch,
      )
    ).length
  )
    fail("branch_denied", 403);
  await t.rows(
    "select set_config('app.actor',$1,true),set_config('app.branch',$2,true),set_config('app.all_branches',$3,true)",
    t.user,
    branch,
    scope === "self" ||
      (t.can("central") &&
        ["inventory", "purchase", "transfer", "approve"].includes(scope))
      ? "on"
      : "off",
  );
}
post("auth/logout", "self", {}, async (t) => {
  await t.rows(
    "update user_sessions set revoked_at=now() where user_id=$1 and revoked_at is null",
    t.user,
  );
  return { revoked: true };
});
get("auth/me", "self", {}, async (t) => ({
  user: t.user,
  employee: t.employee,
  permissions: [...t.permissions],
  branches: await t.rows(
    "select x.branch_id,b.name,b.code from employee_branch_assignments x join branches b on b.id=x.branch_id where employee_id=$1 order by b.code",
    t.employee,
  ),
}));
for (const tab of [
  "users",
  "employees",
  "audit_logs",
  "employee_branch_assignments",
  "user_roles",
  "role_permissions",
])
  get("admin/" + tab, "admin", page, (t, d) =>
    list(t, "select * from " + tab, d),
  );
resource("admin/roles", "roles", "admin", { code: str });
resource("admin/permissions", "permissions", "admin", { code: str });
post("admin/grant", "admin", { role_id: id, permission_id: id }, (t, d) =>
  t.insert("role_permissions", d),
);
post("admin/assign-role", "admin", { user_id: id, role_id: id }, (t, d) =>
  t.insert("user_roles", d),
);
post(
  "admin/assign-branch",
  "admin",
  { employee_id: id, branch_id: id },
  (t, d) => t.insert("employee_branch_assignments", d),
);
post(
  "admin/users",
  "admin",
  {
    subject: str,
    password,
    role_id: id,
    staff_no: str,
    name: str,
    branch_id: id,
    license_ref: str.optional(),
  },
  async (t, d) => {
    const user = await t.insert("users", { subject: d.subject });
    await t.insert("api_passwords", {
      user_id: user.id,
      hash: await hash(d.password, 12),
    });
    const e = await t.insert("employees", {
      user_id: user.id,
      staff_no: d.staff_no,
      name: d.name,
      pharmacist: !!d.license_ref,
      license_ref: d.license_ref,
    });
    await t.insert("employee_branch_assignments", {
      employee_id: e.id,
      branch_id: d.branch_id,
    });
    await t.insert("user_roles", { user_id: user.id, role_id: d.role_id });
    return e;
  },
);
post("admin/disable", "admin", { user_id: id }, async (t, d) => {
  if (t.user === d.user_id) fail("cannot_disable_self");
  await t.rows(
    "update user_sessions set revoked_at=now() where user_id=$1",
    d.user_id,
  );
  await t.rows(
    "update employees set archived_at=now() where user_id=$1",
    d.user_id,
  );
  return t.one(
    "update users set archived_at=now() where id=$1 returning id",
    d.user_id,
  );
});

async function replacePassword(t: Tx, user: string, value: string) {
  await t.one(
    "update api_passwords set hash=$1 where user_id=$2 returning user_id",
    await hash(value, 12),
    user,
  );
  await t.rows(
    "update user_sessions set revoked_at=now() where user_id=$1 and revoked_at is null",
    user,
  );
  return { revoked: true };
}
post(
  "auth/password",
  "read",
  { current_password: password, password },
  async (t, d) => {
    const old = await t.one(
      "select hash from api_passwords where user_id=$1 for update",
      t.user,
    );
    if (!(await compare(d.current_password, old.hash)))
      fail("invalid_credentials", 403);
    return replacePassword(t, t.user, d.password);
  },
);
post("admin/reset-password", "admin", { id, password }, async (t, d) => {
  if (d.id === t.user) fail("cannot_reset_self");
  await t.one("select id from users where id=$1 and archived_at is null", d.id);
  return replacePassword(t, d.id, d.password);
});
