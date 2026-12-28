import { sql } from "drizzle-orm";
import type { Transaction } from "./index.js";

/**
 * Serialize transactions that work on the same logical resource.
 *
 * Postgres runs transactions concurrently, so two requests can both read
 * "nothing there yet" and then both write. Taking a transaction-scoped
 * advisory lock on a resource name makes the second transaction wait until
 * the first one commits or rolls back. The lock is released automatically at
 * the end of the transaction.
 */
export async function lockForTransaction(
  transaction: Transaction,
  resource: string,
): Promise<void> {
  await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${resource}, 0))`);
}
