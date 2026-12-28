/**
 * Production-build E2E fixture.
 *
 * The live E2B verifier is covered at the API boundary with a deterministic
 * provider double. Browser E2E must not depend on an external paid account, so
 * this preload seeds only the two DB-only verification markers and leaves the
 * fake credential in the child-process environment. It is loaded exclusively
 * by e2e/start-production.mjs.
 */
if (process.env.QUILLRA_E2E_SEED_E2B !== "1") {
  throw new Error("The E2B E2E seed may only run in the isolated Playwright fixture.");
}

if (!/^postgres(ql)?:\/\/[^/]+\/quillra_e2e_[0-9a-f]+$/.test(process.env.DATABASE_URL ?? "")) {
  throw new Error("The Playwright E2E fixture requires its own throwaway Postgres database.");
}

// Importing the database module applies the schema migrations first. The API
// entrypoint that loads after this preload reuses the same module and pool.
const { pool } = await import("../packages/api/dist/db/index.js");
const now = new Date();
await pool.query(
  `INSERT INTO instance_settings (key, value, updated_at)
   VALUES ('E2B_ENABLED', 'true', $1), ('E2B_VERIFIED_AT', $2, $1)
   ON CONFLICT (key) DO UPDATE
     SET value = excluded.value, updated_at = excluded.updated_at`,
  [now, now.toISOString()],
);
