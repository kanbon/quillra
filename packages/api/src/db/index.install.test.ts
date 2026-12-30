import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import pg from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sqlAll, sqlGet, sqlRun, useFreshDatabase } from "../test-support/database.js";
import { usageAlertsSent, usageLimits, usageReportsSent } from "./app-schema.js";
import * as schema from "./schema.js";

const migrationsFolder = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "drizzle",
);

const declaredTables: PgTable[] = [];
for (const value of Object.values(schema) as unknown[]) {
  if (is(value, PgTable)) declaredTables.push(value);
}

/** Import db/index.js from scratch, which applies the migrations. */
async function loadFreshDatabase() {
  vi.resetModules();
  return import("./index.js");
}

/** Public tables seen by a connection that never touched db/index.js. */
async function publicTablesBeforeBoot(): Promise<string[]> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const result = await client.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
    );
    return result.rows.map((row) => row.table_name);
  } finally {
    await client.end();
  }
}

async function publicTables(): Promise<string[]> {
  const rows = await sqlAll<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
     ORDER BY table_name`,
  );
  return rows.map((row) => row.table_name);
}

async function appliedMigrationCount(): Promise<number> {
  const row = await sqlGet<{ count: number }>(
    "SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations",
  );
  return row?.count ?? 0;
}

function journalEntryCount(): number {
  const journal = JSON.parse(
    readFileSync(path.join(migrationsFolder, "meta", "_journal.json"), "utf8"),
  ) as { entries: unknown[] };
  return journal.entries.length;
}

type IndexShape = { name: string; unique: boolean; columns: string[] };
type ForeignKeyShape = {
  columns: string[];
  foreignTable: string;
  foreignColumns: string[];
  onDelete: string;
};
type TableShape = {
  columns: Array<{ name: string; type: string; notNull: boolean }>;
  primaryKey: string[];
  indexes: IndexShape[];
  foreignKeys: ForeignKeyShape[];
};

/** "timestamp (3) with time zone" and "timestamp(3) with time zone" compare equal. */
function normalizeType(type: string): string {
  return type.toLowerCase().replace(/\s+\(/g, "(").replace(/\s+/g, " ").trim();
}

function byName<T extends { name: string }>(left: T, right: T): number {
  return left.name.localeCompare(right.name);
}

function foreignKeySortKey(key: ForeignKeyShape): string {
  return `${key.columns.join(",")}->${key.foreignTable}(${key.foreignColumns.join(",")})`;
}

function byForeignKey(left: ForeignKeyShape, right: ForeignKeyShape): number {
  return foreignKeySortKey(left).localeCompare(foreignKeySortKey(right));
}

const DELETE_ACTIONS: Record<string, string> = {
  a: "no action",
  r: "restrict",
  c: "cascade",
  n: "set null",
  d: "set default",
};

async function runtimeShape(tableName: string): Promise<TableShape> {
  const columns = await sqlAll<{ name: string; type: string; notNull: boolean }>(
    `SELECT a.attname AS name,
            format_type(a.atttypid, a.atttypmod) AS type,
            a.attnotnull AS "notNull"
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = $1 AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY a.attnum`,
    [tableName],
  );
  const indexes = await sqlAll<{
    name: string;
    unique: boolean;
    primary: boolean;
    columns: string[];
  }>(
    `SELECT ic.relname AS name,
            i.indisunique AS "unique",
            i.indisprimary AS "primary",
            array_agg(a.attname::text ORDER BY k.ordinality) AS columns
     FROM pg_index i
     JOIN pg_class ic ON ic.oid = i.indexrelid
     JOIN pg_class c ON c.oid = i.indrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ordinality)
     JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
     WHERE n.nspname = 'public' AND c.relname = $1
     GROUP BY ic.relname, i.indisunique, i.indisprimary`,
    [tableName],
  );
  const foreignKeys = await sqlAll<{
    columns: string[];
    foreignTable: string;
    foreignColumns: string[];
    deleteAction: string;
  }>(
    `SELECT (SELECT array_agg(a.attname::text ORDER BY k.ordinality)
             FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ordinality)
             JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum) AS columns,
            fc.relname AS "foreignTable",
            (SELECT array_agg(a.attname::text ORDER BY k.ordinality)
             FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ordinality)
             JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
            ) AS "foreignColumns",
            con.confdeltype::text AS "deleteAction"
     FROM pg_constraint con
     JOIN pg_class c ON c.oid = con.conrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_class fc ON fc.oid = con.confrelid
     WHERE n.nspname = 'public' AND c.relname = $1 AND con.contype = 'f'`,
    [tableName],
  );

  return {
    // Columns are compared by name. A column added by a later migration sits
    // at the end of the table, wherever the schema file declares it.
    columns: columns
      .map((column) => ({ ...column, type: normalizeType(column.type) }))
      .sort(byName),
    primaryKey: indexes.find((index) => index.primary)?.columns ?? [],
    indexes: indexes
      .filter((index) => !index.primary)
      .map((index) => ({ name: index.name, unique: index.unique, columns: index.columns }))
      .sort(byName),
    foreignKeys: foreignKeys
      .map((key) => ({
        columns: key.columns,
        foreignTable: key.foreignTable,
        foreignColumns: key.foreignColumns,
        onDelete: DELETE_ACTIONS[key.deleteAction] ?? key.deleteAction,
      }))
      .sort(byForeignKey),
  };
}

function declaredShape(table: PgTable): TableShape {
  const config = getTableConfig(table);
  const primaryColumns = [
    ...config.columns.filter((column) => column.primary),
    ...config.primaryKeys.flatMap((key) => key.columns),
  ];
  const explicitIndexes = config.indexes.map((index) => {
    if (!index.config.name) throw new Error(`An index on ${config.name} has no name`);
    return {
      name: index.config.name,
      unique: index.config.unique,
      columns: index.config.columns.map((column) => {
        if (!("name" in column) || typeof column.name !== "string") {
          throw new Error(`Index ${index.config.name} must contain direct columns only`);
        }
        return column.name;
      }),
    };
  });
  const columnUniqueIndexes = config.columns
    .filter((column) => column.isUnique)
    .map((column) => {
      if (!column.uniqueName) throw new Error(`Unique column ${column.name} has no name`);
      return { name: column.uniqueName, unique: true, columns: [column.name] };
    });
  const tableUniqueIndexes = config.uniqueConstraints.map((constraint) => {
    if (!constraint.name) throw new Error(`A unique constraint on ${config.name} has no name`);
    return {
      name: constraint.name,
      unique: true,
      columns: constraint.columns.map((column) => column.name),
    };
  });

  return {
    columns: config.columns
      .map((column) => ({
        name: column.name,
        type: normalizeType(column.getSQLType()),
        notNull: column.notNull,
      }))
      .sort(byName),
    primaryKey: primaryColumns.map((column) => column.name),
    indexes: [...explicitIndexes, ...columnUniqueIndexes, ...tableUniqueIndexes].sort(byName),
    foreignKeys: config.foreignKeys
      .map((key) => {
        const reference = key.reference();
        return {
          columns: reference.columns.map((column) => column.name),
          foreignTable: getTableConfig(reference.foreignTable).name,
          foreignColumns: reference.foreignColumns.map((column) => column.name),
          onDelete: key.onDelete ?? "no action",
        };
      })
      .sort(byForeignKey),
  };
}

async function insertUser(id: string, email: string): Promise<void> {
  const now = new Date();
  await sqlRun(
    `INSERT INTO "user"
      (id, name, email, "emailVerified", instance_role, "createdAt", "updatedAt")
     VALUES ($1, $2, $3, true, 'member', $4, $5)`,
    [id, id, email, now, now],
  );
}

async function countRows(tableName: string): Promise<number> {
  const row = await sqlGet<{ count: number }>(`SELECT count(*)::int AS count FROM "${tableName}"`);
  return row?.count ?? -1;
}

beforeEach(async () => {
  await useFreshDatabase();
  vi.resetModules();
});

describe("fresh-install database schema", () => {
  it("creates every declared table, column, key, and index in an empty database", async () => {
    expect(declaredTables.length).toBeGreaterThan(0);
    expect(await publicTablesBeforeBoot()).toEqual([]);

    await loadFreshDatabase();

    const declaredNames = declaredTables.map((table) => getTableConfig(table).name).sort();
    expect(await publicTables()).toEqual(declaredNames);
    for (const table of declaredTables) {
      const name = getTableConfig(table).name;
      expect({ table: name, ...(await runtimeShape(name)) }).toEqual({
        table: name,
        ...declaredShape(table),
      });
    }
    expect(await appliedMigrationCount()).toBe(journalEntryCount());
  });

  it("leaves an already migrated database untouched on the next boot", async () => {
    await loadFreshDatabase();
    await insertUser("member-1", "member@example.com");
    const tablesAfterFirstBoot = await publicTables();
    const indexesAfterFirstBoot = await sqlAll(
      `SELECT tablename, indexname, indexdef FROM pg_indexes
       WHERE schemaname = 'public' ORDER BY tablename, indexname`,
    );
    const migrationsAfterFirstBoot = await sqlAll(
      "SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id",
    );
    expect(migrationsAfterFirstBoot).toHaveLength(journalEntryCount());

    await expect(loadFreshDatabase()).resolves.toBeDefined();

    expect(await publicTables()).toEqual(tablesAfterFirstBoot);
    expect(
      await sqlAll(
        `SELECT tablename, indexname, indexdef FROM pg_indexes
         WHERE schemaname = 'public' ORDER BY tablename, indexname`,
      ),
    ).toEqual(indexesAfterFirstBoot);
    expect(
      await sqlAll("SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id"),
    ).toEqual(migrationsAfterFirstBoot);
    expect(await sqlGet(`SELECT id, email FROM "user"`)).toEqual({
      id: "member-1",
      email: "member@example.com",
    });
  });
});

describe("fresh-install database constraints", () => {
  it("enables foreign-key enforcement", async () => {
    await loadFreshDatabase();

    await expect(
      sqlRun(
        `INSERT INTO project_members (id, project_id, user_id, role)
         VALUES ($1, $2, $3, $4)`,
        ["invalid-member", "missing-project", "missing-user", "client"],
      ),
    ).rejects.toThrow(/violates foreign key constraint/);
    expect(await countRows("project_members")).toBe(0);
  });

  it("cascades project membership deletes", async () => {
    await loadFreshDatabase();

    await insertUser("member-1", "member@example.com");
    await sqlRun("INSERT INTO projects (id, name, github_repo_full_name) VALUES ($1, $2, $3)", [
      "project-1",
      "First site",
      "example/first-site",
    ]);
    await sqlRun(
      `INSERT INTO project_members (id, project_id, user_id, role)
       VALUES ($1, $2, $3, $4)`,
      ["membership-1", "project-1", "member-1", "client"],
    );

    expect(await countRows("project_members")).toBe(1);
    await sqlRun("DELETE FROM projects WHERE id = $1", ["project-1"]);

    expect(await countRows("project_members")).toBe(0);
    expect(await countRows("user")).toBe(1);
  });

  it("enforces stable chat event ids, turn order, and conversation cleanup", async () => {
    await loadFreshDatabase();
    const now = new Date();
    await insertUser("member-1", "member@example.com");
    await sqlRun("INSERT INTO projects (id, name, github_repo_full_name) VALUES ($1, $2, $3)", [
      "project-1",
      "First site",
      "example/first-site",
    ]);
    await sqlRun(
      `INSERT INTO conversations
        (id, project_id, created_by_user_id, title, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      ["conversation-1", "project-1", "member-1", "History", now, now],
    );
    const insertEvent = (eventId: string, turnSequence: number, kind: string, content: string) =>
      sqlRun(
        `INSERT INTO chat_events
          (event_id, project_id, conversation_id, turn_id, turn_sequence, kind, content)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [eventId, "project-1", "conversation-1", "turn-1", turnSequence, kind, content],
      );
    await insertEvent("event-1", 0, "user", "First");

    await expect(insertEvent("event-1", 1, "assistant", "Duplicate id")).rejects.toThrow(
      /duplicate key value violates unique constraint "chat_events_event_id_unique"/,
    );
    await expect(insertEvent("event-2", 0, "assistant", "Duplicate sequence")).rejects.toThrow(
      /duplicate key value violates unique constraint "chat_events_turn_sequence_unique"/,
    );
    expect(await countRows("chat_events")).toBe(1);

    await sqlRun("DELETE FROM conversations WHERE id = $1", ["conversation-1"]);
    expect(await countRows("chat_events")).toBe(0);
  });

  it("bootstraps immutable GitHub bindings and user-scoped OAuth tables", async () => {
    await loadFreshDatabase();
    const now = new Date();
    const projectColumns = await sqlAll<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'projects'`,
    );
    expect(projectColumns.map((column) => column.column_name)).toContain("github_repository_id");
    expect(projectColumns.map((column) => column.column_name)).toContain(
      "github_binding_generation",
    );

    await insertUser("github-user", "github@example.com");
    await sqlRun(
      `INSERT INTO github_oauth_states
        (state_hash, user_id, code_verifier, return_to, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        "state-hash",
        "github-user",
        "encrypted-verifier",
        "/",
        new Date(now.getTime() + 60_000),
        now,
      ],
    );
    await sqlRun(
      `INSERT INTO github_user_connections
        (user_id, github_user_id, github_login, access_token, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      ["github-user", "123", "octocat", "encrypted-token", now, now],
    );
    expect(await countRows("github_oauth_states")).toBe(1);
    expect(await countRows("github_user_connections")).toBe(1);

    await sqlRun(`DELETE FROM "user" WHERE id = $1`, ["github-user"]);
    expect(await countRows("github_oauth_states")).toBe(0);
    expect(await countRows("github_user_connections")).toBe(0);
  });

  it("keeps runtime usage-table types and natural keys aligned with Drizzle", async () => {
    await loadFreshDatabase();

    for (const table of [usageLimits, usageAlertsSent, usageReportsSent]) {
      const name = getTableConfig(table).name;
      const runtime = await runtimeShape(name);
      expect(runtime).toEqual(declaredShape(table));
      expect(runtime.indexes.filter((index) => index.unique)).toHaveLength(1);
    }
  });

  it("rejects a second row for the same usage natural key", async () => {
    await loadFreshDatabase();
    const first = new Date(1);
    const second = new Date(2);

    await sqlRun(
      `INSERT INTO usage_limits (scope, target, warn_usd, updated_at)
       VALUES ('global', '', 20, $1)`,
      [first],
    );
    await sqlRun(
      `INSERT INTO usage_alerts_sent (scope, target, month_ymd, kind, sent_at)
       VALUES ('global', '', '2026-07', 'warn', $1)`,
      [first],
    );
    await sqlRun(
      `INSERT INTO usage_reports_sent (user_id, month_ymd, sent_at)
       VALUES ('user-1', '2026-07', $1)`,
      [first],
    );

    await expect(
      sqlRun(
        `INSERT INTO usage_limits (scope, target, warn_usd, updated_at)
         VALUES ('global', '', 30, $1)`,
        [second],
      ),
    ).rejects.toThrow(
      /duplicate key value violates unique constraint "usage_limits_scope_target_unique"/,
    );
    await expect(
      sqlRun(
        `INSERT INTO usage_alerts_sent (scope, target, month_ymd, kind, sent_at)
         VALUES ('global', '', '2026-07', 'warn', $1)`,
        [second],
      ),
    ).rejects.toThrow(
      /duplicate key value violates unique constraint "usage_alerts_sent_scope_target_month_kind_unique"/,
    );
    await expect(
      sqlRun(
        `INSERT INTO usage_reports_sent (user_id, month_ymd, sent_at)
         VALUES ('user-1', '2026-07', $1)`,
        [second],
      ),
    ).rejects.toThrow(
      /duplicate key value violates unique constraint "usage_reports_sent_user_month_unique"/,
    );

    expect(await sqlGet("SELECT warn_usd FROM usage_limits")).toEqual({ warn_usd: 20 });
    expect(await sqlGet("SELECT sent_at FROM usage_alerts_sent")).toEqual({ sent_at: first });
    expect(await sqlGet("SELECT sent_at FROM usage_reports_sent")).toEqual({ sent_at: first });
  });
});
