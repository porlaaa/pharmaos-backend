import { z } from "zod";
import { Pool } from "pg";
import { id, transaction } from "./core";
import { authorizeActor } from "./auth";
import { releaseExpired } from "./stock";
const job = z.strictObject({ org: id, user: id, branch: id });
export async function sweep(db: Pool, config: z.infer<typeof job>) {
  return transaction(db, config.org, async (t) => {
    const e = await t.one(
      "select e.id from employees e join users u on u.id=e.user_id where u.id=$1 and e.archived_at is null and u.archived_at is null",
      config.user,
    );
    await authorizeActor(t, config.user, e.id, config.branch, "inventory");
    const result = await releaseExpired(t);
    if (result.released)
      await t.audit("release-expired", "stock_reservations", t.user);
    return result;
  });
}
export function schedule(
  db: Pool,
  settings: unknown = JSON.parse(process.env.RESERVATION_JOBS || "[]"),
) {
  const jobs = z.array(job).parse(settings);
  if (!jobs.length) return () => {};
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      for (const config of jobs)
        try {
          await sweep(db, config);
        } catch {
          console.error("Reservation release failed");
        }
    } finally {
      running = false;
    }
  }
  const timer = setInterval(tick, 60000);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
