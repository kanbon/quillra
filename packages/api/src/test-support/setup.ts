import { afterAll } from "vitest";
import { cleanupTestDatabases, useFreshDatabase } from "./database.js";

// One empty database per test file. Files that reset state between test
// cases call useFreshDatabase() themselves.
await useFreshDatabase();

afterAll(async () => {
  await cleanupTestDatabases();
});
