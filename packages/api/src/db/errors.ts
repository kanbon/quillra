/** Postgres SQLSTATE for a violated UNIQUE constraint or unique index. */
const UNIQUE_VIOLATION = "23505";

/**
 * True when a failed query broke a unique constraint. Drizzle wraps driver
 * errors, so the SQLSTATE code may sit on the error itself or on its cause.
 */
export function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
    if ((current as { code?: unknown }).code === UNIQUE_VIOLATION) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
