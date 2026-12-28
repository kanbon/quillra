/**
 * Spend guardrails for Quillra. Every agent run gets a cheap "can this
 * user still chat?" check before it starts (hard cap) and a threshold
 * sweep after it finishes (warn + cap crossings).
 *
 * Limits live in three scopes, looked up in order of specificity:
 *
 *   1. "user"   target = userId
 *   2. "role"   target = project role the user has in *this* project
 *   3. "global" target = ""
 *
 * A row can set just warn_usd OR just hard_usd, the other falls
 * through to the next scope. Built-in defaults at the bottom: warn =
 * $20, hard = null (no cap).
 *
 * Owners (user.instanceRole === "owner") are exempt from hard caps.
 * They can never lock themselves out of their own instance.
 */
import { and, eq, gte, sql } from "drizzle-orm";
import type { ProjectRole } from "../db/app-schema.js";
import { agentRuns, usageAlertsSent, usageLimits } from "../db/app-schema.js";
import { user } from "../db/auth-schema.js";
import { db } from "../db/index.js";
import { getInstanceSetting } from "./instance-settings.js";

export type EffectiveLimits = {
  warnUsd: number | null;
  hardUsd: number | null;
  /** Which scope supplied the winning `warnUsd` (one source per field). */
  warnSource: "user" | "role" | "global" | "default";
  hardSource: "user" | "role" | "global" | "default";
};

const DEFAULT_WARN_USD = 20;
const DEFAULT_HARD_USD: number | null = null;

type LimitRow = { scope: string; target: string; warn_usd: number | null; hard_usd: number | null };

async function readLimitRow(
  scope: "user" | "role" | "global",
  target: string,
): Promise<LimitRow | null> {
  const [row] = await db
    .select({
      scope: usageLimits.scope,
      target: usageLimits.target,
      warn_usd: usageLimits.warnUsd,
      hard_usd: usageLimits.hardUsd,
    })
    .from(usageLimits)
    .where(and(eq(usageLimits.scope, scope), eq(usageLimits.target, target)))
    .limit(1);
  return row ?? null;
}

export async function getEffectiveLimits(
  userId: string,
  roleInProject: ProjectRole,
): Promise<EffectiveLimits> {
  const userRow = await readLimitRow("user", userId);
  const roleRow = await readLimitRow("role", roleInProject);
  const globalRow = await readLimitRow("global", "");

  const pick = (
    field: "warn_usd" | "hard_usd",
  ): { value: number | null; source: EffectiveLimits["warnSource"] } => {
    if (userRow && userRow[field] != null) return { value: userRow[field], source: "user" };
    if (roleRow && roleRow[field] != null) return { value: roleRow[field], source: "role" };
    if (globalRow && globalRow[field] != null) return { value: globalRow[field], source: "global" };
    return {
      value: field === "warn_usd" ? DEFAULT_WARN_USD : DEFAULT_HARD_USD,
      source: "default",
    };
  };

  const warn = pick("warn_usd");
  const hard = pick("hard_usd");
  return {
    warnUsd: warn.value,
    hardUsd: hard.value,
    warnSource: warn.source,
    hardSource: hard.source,
  };
}

/** First millisecond of the current calendar month, local time. Used
 *  as the lower bound for MTD spend aggregation. */
export function firstOfCurrentMonthMs(now: Date = new Date()): number {
  const d = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
  return d.getTime();
}

/** "YYYY-MM" for the current month. Used as the dedupe key for
 *  usage_alerts_sent so a single crossing only emails once. */
export function currentMonthYmd(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

/** SUM(cost_usd) of every run this user has started since the start
 *  of the current calendar month. */
export async function getMonthToDateSpend(userId: string, now: Date = new Date()): Promise<number> {
  const start = new Date(firstOfCurrentMonthMs(now));
  const [row] = await db
    .select({
      total: sql<number>`coalesce(sum(${agentRuns.costUsd}::double precision), 0)::double precision`,
    })
    .from(agentRuns)
    .where(and(eq(agentRuns.userId, userId), gte(agentRuns.createdAt, start)));
  return row?.total ?? 0;
}

/** True when a run MUST be rejected because the user has already spent
 *  past their hard cap this month. Owners bypass every cap. */
export async function shouldBlockRun(
  userId: string,
  roleInProject: ProjectRole,
  now: Date = new Date(),
  options: { allowOwnerExemption?: boolean } = {},
): Promise<{ blocked: boolean; limits: EffectiveLimits; spend: number }> {
  const limits = await getEffectiveLimits(userId, roleInProject);
  const spend = await getMonthToDateSpend(userId, now);

  if (limits.hardUsd == null) {
    return { blocked: false, limits, spend };
  }

  // A global owner session can never lock the operator out of their instance.
  // A project-scoped client session for that same user must not inherit this
  // instance-wide privilege.
  if (options.allowOwnerExemption !== false) {
    const [u] = await db
      .select({ instanceRole: user.instanceRole })
      .from(user)
      .where(eq(user.id, userId))
      .limit(1);
    if (u?.instanceRole === "owner") {
      return { blocked: false, limits, spend };
    }
  }

  return { blocked: spend >= limits.hardUsd, limits, spend };
}

/**
 * Record that an alert of `kind` has been sent for (scope, target) in
 * the given month. Returns true if the row was newly inserted (caller
 * should actually send the email), false if it already existed (dedup).
 */
export async function markAlertSent(
  scope: EffectiveLimits["warnSource"],
  target: string,
  monthYmd: string,
  kind: "warn" | "hard",
): Promise<boolean> {
  if (scope === "default") return true; // never seen; treat as new
  try {
    const existing = await db
      .select()
      .from(usageAlertsSent)
      .where(
        and(
          eq(usageAlertsSent.scope, scope),
          eq(usageAlertsSent.target, target),
          eq(usageAlertsSent.monthYmd, monthYmd),
          eq(usageAlertsSent.kind, kind),
        ),
      )
      .limit(1);
    if (existing.length > 0) return false;
    await db.insert(usageAlertsSent).values({
      scope,
      target,
      monthYmd,
      kind,
      sentAt: new Date(),
    });
    return true;
  } catch {
    // Conflict, another request already marked it. Treat as already-sent
    // so the caller doesn't double-email on a race.
    return false;
  }
}

export async function getAlertRecipientEmail(fallback: string | null): Promise<string | null> {
  const explicit = await getInstanceSetting("USAGE_ALERT_EMAIL");
  if (explicit?.trim()) return explicit.trim();
  return fallback;
}

/** Look up the organization owner's email, the default recipient when
 *  USAGE_ALERT_EMAIL isn't set. */
export async function getOwnerEmail(): Promise<string | null> {
  const [owner] = await db
    .select({ email: user.email })
    .from(user)
    .where(eq(user.instanceRole, "owner"))
    .limit(1);
  return owner?.email ?? null;
}

export async function listUsageLimitRows(): Promise<LimitRow[]> {
  const rows = await db.select().from(usageLimits);
  return rows.map((r) => ({
    scope: r.scope,
    target: r.target,
    warn_usd: r.warnUsd,
    hard_usd: r.hardUsd,
  }));
}

export async function upsertUsageLimit(
  scope: "global" | "role" | "user",
  target: string,
  warnUsd: number | null,
  hardUsd: number | null,
): Promise<void> {
  const t = scope === "global" ? "" : target;
  // If both are null AND the row exists, delete it (nothing to inherit from
  // at this scope, clean up noise).
  if (warnUsd == null && hardUsd == null) {
    await db
      .delete(usageLimits)
      .where(and(eq(usageLimits.scope, scope), eq(usageLimits.target, t)));
    return;
  }
  const updatedAt = new Date();
  await db
    .insert(usageLimits)
    .values({ scope, target: t, warnUsd, hardUsd, updatedAt })
    .onConflictDoUpdate({
      target: [usageLimits.scope, usageLimits.target],
      set: { warnUsd, hardUsd, updatedAt },
    });
}
