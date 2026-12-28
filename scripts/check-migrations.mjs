// Fails when packages/api/src/db/*-schema.ts changed without a matching SQL
// migration. `drizzle-kit generate` compares the schema with the committed
// snapshot and writes a new migration only when they differ.
import { execFileSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const apiDirectory = fileURLToPath(new URL("../packages/api/", import.meta.url));
const migrationsDirectory = fileURLToPath(new URL("../packages/api/drizzle/", import.meta.url));

function listMigrationFiles() {
  return readdirSync(migrationsDirectory, { recursive: true }).map(String).sort();
}

const before = listMigrationFiles();
execFileSync("pnpm", ["exec", "drizzle-kit", "generate", "--name", "pending"], {
  cwd: apiDirectory,
  stdio: ["ignore", "ignore", "inherit"],
});
const created = listMigrationFiles().filter((file) => !before.includes(file));

if (created.length > 0) {
  for (const file of created)
    rmSync(new URL(file, new URL("../packages/api/drizzle/", import.meta.url)));
  console.error(
    "The database schema changed without a migration. Run `pnpm db:generate` and commit the new files in packages/api/drizzle.",
  );
  console.error(
    "Note: drizzle/meta/_journal.json was updated by this check; restore it with git before generating.",
  );
  process.exit(1);
}

console.info("database migrations match the schema");
