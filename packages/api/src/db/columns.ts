import { timestamp } from "drizzle-orm/pg-core";

/**
 * Timestamp column shared by every table: `timestamptz(3)` in Postgres,
 * `Date` in TypeScript. Millisecond precision matches what JavaScript dates
 * can represent, so a value survives a round trip unchanged.
 */
export function timestampMs(name: string) {
  return timestamp(name, { withTimezone: true, mode: "date", precision: 3 });
}
