/**
 * Postgres support for the test suite.
 *
 * Every test file gets its own empty database, created by `setup.ts` before
 * the file runs. A test that needs a pristine database per test case calls
 * `useFreshDatabase()` and then `vi.resetModules()` before importing the code
 * under test. Pools and databases are cleaned up automatically.
 *
 * The server comes from `TEST_DATABASE_URL`; its role must be allowed to
 * create databases. `docker compose up -d db` provides a matching one.
 */
import { randomBytes } from "node:crypto";
import pg from "pg";

const DEFAULT_ADMIN_URL = "postgres://quillra:quillra@127.0.0.1:5432/quillra";

type TestDatabaseState = {
  pools: Set<pg.Pool>;
  databases: Set<string>;
  patched: boolean;
};

// `vi.resetModules()` re-evaluates this module, so the bookkeeping lives on
// the global object where every copy finds the same state.
const stateKey = Symbol.for("quillra.test-database-state");
const globalWithState = globalThis as typeof globalThis & {
  [stateKey]?: TestDatabaseState;
};
if (!globalWithState[stateKey]) {
  globalWithState[stateKey] = { pools: new Set(), databases: new Set(), patched: false };
}
const state = globalWithState[stateKey];

if (!state.patched) {
  // Record every pool the code under test opens so it can be closed before
  // its database is dropped.
  const OriginalPool = pg.Pool;
  class TrackedPool extends OriginalPool {
    constructor(config?: pg.PoolConfig) {
      super(config);
      state.pools.add(this);
    }
  }
  pg.Pool = TrackedPool;
  state.patched = true;
}

function adminUrl(): string {
  return process.env.TEST_DATABASE_URL?.trim() || DEFAULT_ADMIN_URL;
}

async function withAdminClient<T>(operation: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: adminUrl() });
  try {
    await client.connect();
  } catch (error) {
    throw new Error(
      `Tests need a Postgres server at TEST_DATABASE_URL (${adminUrl().replace(/:[^:@/]*@/, ":***@")}). Start one with "docker compose up -d db". Cause: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  try {
    return await operation(client);
  } finally {
    await client.end();
  }
}

async function closePools(): Promise<void> {
  const pools = [...state.pools];
  state.pools.clear();
  await Promise.all(pools.map((pool) => (pool.ended ? undefined : pool.end().catch(() => {}))));
}

async function dropDatabases(): Promise<void> {
  const names = [...state.databases];
  state.databases.clear();
  if (names.length === 0) return;
  await withAdminClient(async (client) => {
    for (const name of names) {
      await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
  });
}

/**
 * Close everything the previous test opened, create an empty database, and
 * point `DATABASE_URL` at it. The schema is applied when the code under test
 * imports `db/index.js`.
 */
export async function useFreshDatabase(): Promise<string> {
  await closePools();
  await dropDatabases();
  const name = `quillra_test_${randomBytes(8).toString("hex")}`;
  await withAdminClient((client) => client.query(`CREATE DATABASE "${name}"`));
  state.databases.add(name);
  const url = new URL(adminUrl());
  url.pathname = `/${name}`;
  process.env.DATABASE_URL = url.toString();
  return url.toString();
}

/** Close all pools and drop all databases this worker created. */
export async function cleanupTestDatabases(): Promise<void> {
  await closePools();
  await dropDatabases();
}

async function currentPool(): Promise<pg.Pool> {
  // Resolved on every call so the helpers follow `vi.resetModules()`.
  const { pool } = await import("../db/index.js");
  return pool;
}

type SqlValue = string | number | boolean | Date | null | undefined;

/** Run a statement against the database under test and return all rows. */
export async function sqlAll<T = Record<string, unknown>>(
  text: string,
  values: SqlValue[] = [],
): Promise<T[]> {
  const result = await (await currentPool()).query(text, values);
  return result.rows as T[];
}

/** Run a statement and return its first row, if any. */
export async function sqlGet<T = Record<string, unknown>>(
  text: string,
  values: SqlValue[] = [],
): Promise<T | undefined> {
  return (await sqlAll<T>(text, values))[0];
}

/** Run a statement and return the number of affected rows. */
export async function sqlRun(text: string, values: SqlValue[] = []): Promise<number> {
  const result = await (await currentPool()).query(text, values);
  return result.rowCount ?? 0;
}
