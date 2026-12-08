// D1 schema bootstrap.
//
// The deploy that runs on push provisions the database itself, but a brand-new
// database has no tables. Instead of requiring `wrangler d1 migrations apply`
// after the first deploy, the Worker applies the same SQL as
// migrations/0001_init.sql the first time it finds the tables missing.
//
// The statements are all `IF NOT EXISTS`, so two isolates racing on the first
// request both succeed. The check runs once per isolate, not per request.
import schemaSql from "../migrations/0001_init.sql";
import sealsSql from "../migrations/0002_seals.sql";

// The file is for humans (comments, blank lines) and for `wrangler d1 migrations`.
// D1 wants one prepared statement at a time, so split it into individual ones.
// Every table the code needs. A database created before a migration existed has
// some of them, so the check is per table rather than per migration file: the
// statements are all IF NOT EXISTS, and re-running them is free.
const TABLES = ["uploads", "seals"];

const STATEMENTS = [schemaSql, sealsSql]
  .join("\n")
  .replace(/^\s*--.*$/gm, "")
  .split(/;\s*(?:\r?\n|$)/)
  .map((statement) => statement.trim())
  .filter(Boolean);

let ready;

export function ensureSchema(env) {
  if (!env.DB) return Promise.resolve();
  ready ??= (async () => {
    const found = await env.DB.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${TABLES.map(() => "?").join(", ")})`,
    )
      .bind(...TABLES)
      .all();
    const have = new Set((found?.results || []).map((r) => r.name));
    if (!TABLES.every((t) => have.has(t))) await env.DB.batch(STATEMENTS.map((sql) => env.DB.prepare(sql)));
  })().catch((err) => {
    ready = undefined; // retry on the next request instead of caching the failure
    throw err;
  });
  return ready;
}
