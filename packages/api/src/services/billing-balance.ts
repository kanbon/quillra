/**
 * The prepaid AI balance of a site admin.
 *
 * AI usage is paid in advance: every run on an admin's websites is booked
 * against their balance at the API cost plus the markup, converted to euros.
 * Each website adds a free starting credit, admins top up through Stripe,
 * and runs are refused once the balance is used up. The monthly fee per
 * website is not part of this; it is invoiced to the card (services/billing.ts).
 *
 * Warning mails go to the admin when the balance is empty and when it falls
 * to a level that lasts only a few more days at the pace of the last week.
 */
import { and, desc, eq, gte, lt, ne, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
  type BillingLedgerKind,
  billingBalanceSettings,
  billingCustomers,
  billingLedger,
  projectMembers,
  projects,
} from "../db/app-schema.js";
import { user } from "../db/auth-schema.js";
import { db } from "../db/index.js";
import {
  billingPeriodOf,
  billingPeriodRange,
  ensureStripeCustomer,
  gatewayFor,
  getBillingSettings,
  isInstanceOwner,
} from "./billing.js";
import type { StripeBillingGateway } from "./billing-stripe.js";
import { renderBrandedEmail } from "./email-template.js";
import { getUsdToEurRate } from "./exchange-rate.js";
import { isMailerEnabled, sendEmail } from "./mailer.js";

const MICROS_PER_CENT = 10_000;
const DAY_MS = 24 * 60 * 60_000;
/** Used only when no exchange rate was ever available; replaced by the next real one. */
const LAST_RESORT_USD_TO_EUR = 0.9;

export const DEFAULT_WARN_DAYS: readonly number[] = [3, 1];
export const DEFAULT_WARN_MIN_CENTS = 2000;
export const TOP_UP_LIMITS = {
  minCents: 1000,
  maxCents: 200_000,
  presetsCents: [2000, 5000, 10_000, 20_000],
} as const;
/** The warning stage of an empty balance; above every runway level. */
export const EMPTY_STAGE = 100;

function microsToCents(micros: number): number {
  return Math.round(micros / MICROS_PER_CENT);
}

// --- Balance -------------------------------------------------------------------

/**
 * Book the free starting credit for every website of this admin that does not
 * have one yet. Runs lazily, so websites that existed before billing was
 * switched on get their credit as well. Booked once per website.
 */
export async function ensureWelcomeCredits(userId: string): Promise<void> {
  const settings = await getBillingSettings();
  if (!settings.enabled || settings.welcomeCreditCents <= 0) return;
  const missing = await db
    .select({ id: projects.id })
    .from(projects)
    .leftJoin(billingLedger, eq(billingLedger.reference, sql`'welcome:' || ${projects.id}`))
    .where(and(eq(projects.billingUserId, userId), sql`${billingLedger.id} is null`));
  if (missing.length === 0) return;
  await db
    .insert(billingLedger)
    .values(
      missing.map((project) => ({
        id: nanoid(),
        userId,
        kind: "welcome_credit" as const,
        amountMicros: settings.welcomeCreditCents * MICROS_PER_CENT,
        projectId: project.id,
        reference: `welcome:${project.id}`,
      })),
    )
    .onConflictDoNothing({ target: billingLedger.reference });
}

type BalanceState = {
  balanceMicros: number;
  usage7dMicros: number;
  /** Average usage per day over the last week; null until a week of data exists. */
  dailyBurnMicros: number | null;
  /** True once the admin has paid in, which is when the fixed minimum starts to apply. */
  funded: boolean;
};

async function readBalanceState(userId: string, now: Date = new Date()): Promise<BalanceState> {
  await ensureWelcomeCredits(userId);
  const weekAgo = new Date(now.getTime() - 7 * DAY_MS);
  const [row] = await db
    .select({
      balance: sql<number>`coalesce(sum(${billingLedger.amountMicros}), 0)::double precision`,
      usage7d: sql<number>`coalesce(-sum(${billingLedger.amountMicros}) filter (where ${billingLedger.kind} = 'usage' and ${billingLedger.createdAt} >= ${weekAgo}), 0)::double precision`,
      firstUsage: sql<Date | null>`min(${billingLedger.createdAt}) filter (where ${billingLedger.kind} = 'usage')`,
      funded: sql<boolean>`coalesce(bool_or(${billingLedger.kind} = 'top_up' or (${billingLedger.kind} = 'adjustment' and ${billingLedger.amountMicros} > 0)), false)`,
    })
    .from(billingLedger)
    .where(eq(billingLedger.userId, userId));
  const firstUsage = row?.firstUsage ? new Date(row.firstUsage) : null;
  const hasWeekOfData = firstUsage !== null && firstUsage.getTime() <= weekAgo.getTime();
  const usage7dMicros = row?.usage7d ?? 0;
  return {
    balanceMicros: row?.balance ?? 0,
    usage7dMicros,
    dailyBurnMicros: hasWeekOfData ? usage7dMicros / 7 : null,
    funded: row?.funded ?? false,
  };
}

export async function getBalanceCents(userId: string): Promise<number> {
  return microsToCents((await readBalanceState(userId)).balanceMicros);
}

/**
 * Whether AI runs on a website must be refused because its admin's balance is
 * used up. Never blocks while billing is off, for sites without a paying
 * admin, or for the instance owner.
 */
export async function isBalanceExhausted(projectBillingUserId: string | null): Promise<boolean> {
  if (!projectBillingUserId) return false;
  if (!(await getBillingSettings()).enabled) return false;
  if (await isInstanceOwner(projectBillingUserId)) return false;
  return (await readBalanceState(projectBillingUserId)).balanceMicros <= 0;
}

export const BALANCE_EXHAUSTED_MESSAGE =
  "The AI balance of this website is used up. The site admin can top it up under Billing.";

// --- Warning levels ------------------------------------------------------------

export type WarningSettings = { days: number[]; minCents: number };

export function parseWarnDays(raw: string | null | undefined): number[] {
  const parsed = (raw ?? "")
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((value) => Number.isInteger(value) && value >= 1 && value <= 60);
  const unique = [...new Set(parsed)].sort((a, b) => b - a).slice(0, 3);
  return unique.length > 0 ? unique : [...DEFAULT_WARN_DAYS];
}

/**
 * The balance levels that trigger a warning, highest first.
 *
 * Each configured number of days becomes the amount that lasts that long at
 * the average daily usage of the last week. The first level is replaced by
 * the fixed minimum when no weekly usage is known yet or when it would be
 * lower than that minimum. The fixed minimum applies only to admins who have
 * paid in: a balance that consists of the free credit alone would otherwise
 * be "low" from its first run.
 */
export function warningLevels(input: {
  dailyBurnMicros: number | null;
  days: readonly number[];
  minMicros: number;
  funded: boolean;
}): number[] {
  const days = [...new Set(input.days)].sort((a, b) => b - a);
  const levels: number[] = [];
  days.forEach((day, index) => {
    const byUsage = input.dailyBurnMicros === null ? null : day * input.dailyBurnMicros;
    const useMinimum =
      index === 0 &&
      input.funded &&
      input.minMicros > 0 &&
      (byUsage === null || byUsage < input.minMicros);
    if (useMinimum) levels.push(input.minMicros);
    else if (byUsage !== null && byUsage > 0) levels.push(byUsage);
  });
  return levels;
}

/** 0 above every level, 1 at the first level, and so on; EMPTY_STAGE at zero. */
export function warningStage(balanceMicros: number, levels: readonly number[]): number {
  if (balanceMicros <= 0) return EMPTY_STAGE;
  return levels.filter((level) => balanceMicros <= level).length;
}

async function readWarningSettings(userId: string): Promise<WarningSettings & { stage: number }> {
  const [row] = await db
    .select()
    .from(billingBalanceSettings)
    .where(eq(billingBalanceSettings.userId, userId))
    .limit(1);
  return {
    days: parseWarnDays(row?.warnDays),
    minCents: row?.warnMinCents ?? DEFAULT_WARN_MIN_CENTS,
    stage: row?.warnStage ?? 0,
  };
}

export async function updateWarningSettings(userId: string, input: WarningSettings): Promise<void> {
  const warnDays = parseWarnDays(input.days.join(",")).join(",");
  await db
    .insert(billingBalanceSettings)
    .values({ userId, warnDays, warnMinCents: input.minCents })
    .onConflictDoUpdate({
      target: billingBalanceSettings.userId,
      set: { warnDays, warnMinCents: input.minCents },
    });
  await evaluateBalanceWarnings(userId, { silent: true });
}

// --- Warning mails -------------------------------------------------------------

export type BalanceMail = {
  kind: "empty" | "low";
  to: string;
  name: string;
  balanceCents: number;
  /** Days the balance lasts at last week's pace; null when unknown. */
  runwayDays: number | null;
  billingUrl: string;
};

function formatEuroCents(cents: number): string {
  return `EUR ${(cents / 100).toFixed(2)}`;
}

function billingPageUrl(): string {
  const base = (
    process.env.BETTER_AUTH_URL ?? `http://localhost:${process.env.PORT ?? 3000}`
  ).replace(/\/+$/, "");
  return `${base}/billing`;
}

async function sendBalanceMail(mail: BalanceMail): Promise<void> {
  if (!(await isMailerEnabled())) {
    console.warn(`[billing] mailer disabled, no ${mail.kind} balance mail for ${mail.to}`);
    return;
  }
  const firstName = mail.name.split(" ")[0];
  const empty = mail.kind === "empty";
  const days = mail.runwayDays === null ? null : Math.max(1, Math.round(mail.runwayDays));
  const title = empty ? "Your AI balance is used up" : "Your AI balance is running low";
  const { html, text } = await renderBrandedEmail({
    title,
    preheader: empty
      ? "The AI assistant on your websites is paused until you top up."
      : `${formatEuroCents(mail.balanceCents)} left.`,
    body: {
      greeting: `Hi${firstName ? ` ${firstName}` : ""},`,
      paragraphs: empty
        ? [
            "The prepaid AI balance for your websites is used up. The AI assistant on your websites is paused, so your clients cannot make changes through the chat right now.",
            "Top up your balance to switch it back on. Your websites themselves stay online.",
          ]
        : [
            days === null
              ? `Your prepaid AI balance is down to ${formatEuroCents(mail.balanceCents)}.`
              : `Your prepaid AI balance is down to ${formatEuroCents(mail.balanceCents)}. At the usage of the last 7 days that lasts about ${days} more ${days === 1 ? "day" : "days"}.`,
            "When the balance is used up, the AI assistant on your websites pauses until you top up.",
          ],
      cta: { label: "Top up balance", url: mail.billingUrl },
      signature: "- Quillra",
    },
  });
  await sendEmail({
    to: mail.to,
    subject: empty ? title : `${title}: ${formatEuroCents(mail.balanceCents)} left`,
    html,
    text,
  });
}

/**
 * Compare the balance with the admin's warning levels and mail the admin
 * when it has reached a lower level than the one last announced. A level is
 * announced once; a top-up that lifts the balance above it arms it again.
 */
export async function evaluateBalanceWarnings(
  userId: string,
  options: { silent?: boolean; sendMail?: (mail: BalanceMail) => Promise<void>; now?: Date } = {},
): Promise<void> {
  if (!(await getBillingSettings()).enabled) return;
  const state = await readBalanceState(userId, options.now);
  const settings = await readWarningSettings(userId);
  const levels = warningLevels({
    dailyBurnMicros: state.dailyBurnMicros,
    days: settings.days,
    minMicros: settings.minCents * MICROS_PER_CENT,
    funded: state.funded,
  });
  const stage = warningStage(state.balanceMicros, levels);
  if (stage === settings.stage) return;

  if (stage < settings.stage || options.silent) {
    await db
      .insert(billingBalanceSettings)
      .values({ userId, warnStage: stage })
      .onConflictDoUpdate({ target: billingBalanceSettings.userId, set: { warnStage: stage } });
    return;
  }
  // Raise the stage first and mail only if this call raised it, so two runs
  // that finish together announce a level once.
  const raised = await db
    .insert(billingBalanceSettings)
    .values({ userId, warnStage: stage })
    .onConflictDoUpdate({
      target: billingBalanceSettings.userId,
      set: { warnStage: stage },
      setWhere: lt(billingBalanceSettings.warnStage, stage),
    })
    .returning({ userId: billingBalanceSettings.userId });
  if (raised.length === 0) return;

  const [account] = await db
    .select({ email: user.email, name: user.name })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  if (!account) return;
  const runwayDays =
    state.dailyBurnMicros && state.dailyBurnMicros > 0
      ? state.balanceMicros / state.dailyBurnMicros
      : null;
  await (options.sendMail ?? sendBalanceMail)({
    kind: stage === EMPTY_STAGE ? "empty" : "low",
    to: account.email,
    name: account.name ?? "",
    balanceCents: Math.max(0, microsToCents(state.balanceMicros)),
    runwayDays,
    billingUrl: billingPageUrl(),
  });
}

// --- Booking usage -------------------------------------------------------------

async function usdToEurRateForCharge(
  fixedRate: number | null,
  fetchRate: () => Promise<number>,
): Promise<number> {
  if (fixedRate) return fixedRate;
  try {
    return await fetchRate();
  } catch (error) {
    // A run must be booked even when the rate feed is down: fall back to the
    // rate of the most recent booking.
    console.warn("[billing] no current exchange rate, using the last booked one:", error);
    const [last] = await db
      .select({ rate: billingLedger.usdToEurRate })
      .from(billingLedger)
      .where(and(eq(billingLedger.kind, "usage"), sql`${billingLedger.usdToEurRate} is not null`))
      .orderBy(desc(billingLedger.createdAt))
      .limit(1);
    return last?.rate ?? LAST_RESORT_USD_TO_EUR;
  }
}

export type RunCharge = {
  agentRunId: string;
  projectId: string;
  /** The site's paying admin as stamped on the run; null means "not billed". */
  billingUserId: string | null;
  runUserId: string;
  costUsd: number;
};

/**
 * Deduct one AI run from the balance of the site's admin. Booked once per
 * run. The warning check runs afterwards and never fails the booking.
 */
export async function chargeRun(
  charge: RunCharge,
  dependencies: {
    fetchUsdToEurRate?: () => Promise<number>;
    sendMail?: (mail: BalanceMail) => Promise<void>;
  } = {},
): Promise<void> {
  if (!charge.billingUserId || !(charge.costUsd > 0)) return;
  const settings = await getBillingSettings();
  if (!settings.enabled) return;
  const rate = await usdToEurRateForCharge(
    settings.fixedUsdToEurRate,
    dependencies.fetchUsdToEurRate ?? (() => getUsdToEurRate()),
  );
  const micros = Math.round(
    charge.costUsd * (1 + settings.aiMarkupPercent / 100) * rate * 1_000_000,
  );
  await ensureWelcomeCredits(charge.billingUserId);
  await db
    .insert(billingLedger)
    .values({
      id: nanoid(),
      userId: charge.billingUserId,
      kind: "usage",
      amountMicros: -micros,
      projectId: charge.projectId,
      runUserId: charge.runUserId,
      costUsd: charge.costUsd,
      usdToEurRate: rate,
      markupPercent: settings.aiMarkupPercent,
      reference: `run:${charge.agentRunId}`,
    })
    .onConflictDoNothing({ target: billingLedger.reference });
  await evaluateBalanceWarnings(charge.billingUserId, { sendMail: dependencies.sendMail }).catch(
    (error) => console.warn("[billing] balance warning check failed:", error),
  );
}

// --- Credits -------------------------------------------------------------------

export async function createTopUpUrl(
  userId: string,
  amountCents: number,
  returnUrl: string,
  gateway?: StripeBillingGateway,
): Promise<string> {
  if (
    !Number.isInteger(amountCents) ||
    amountCents < TOP_UP_LIMITS.minCents ||
    amountCents > TOP_UP_LIMITS.maxCents
  ) {
    throw new RangeError("The top-up amount is outside the allowed range.");
  }
  const settings = await getBillingSettings();
  const stripe = gateway ?? gatewayFor(settings);
  const customerId = await ensureStripeCustomer(userId, stripe);
  return stripe.createTopUpSession({
    customerId,
    userId,
    amountCents,
    automaticTax: settings.automaticTax,
    successUrl: `${returnUrl}?billing=topped-up`,
    cancelUrl: `${returnUrl}?billing=cancelled`,
  });
}

/** Credit a paid Stripe top-up. Booked once per Checkout session. */
export async function applyTopUpPaid(event: {
  sessionId: string;
  customerId: string;
  amountCents: number;
}): Promise<void> {
  if (!(event.amountCents > 0)) return;
  const [customer] = await db
    .select({ userId: billingCustomers.userId })
    .from(billingCustomers)
    .where(eq(billingCustomers.stripeCustomerId, event.customerId))
    .limit(1);
  if (!customer) {
    console.error(`[billing] paid top-up ${event.sessionId} belongs to no known customer`);
    return;
  }
  await db
    .insert(billingLedger)
    .values({
      id: nanoid(),
      userId: customer.userId,
      kind: "top_up",
      amountMicros: event.amountCents * MICROS_PER_CENT,
      reference: `stripe:${event.sessionId}`,
    })
    .onConflictDoNothing({ target: billingLedger.reference });
  await evaluateBalanceWarnings(customer.userId).catch((error) =>
    console.warn("[billing] balance warning check failed:", error),
  );
}

/** The owner adds or removes credit by hand, for example as goodwill. */
export async function adjustBalance(input: {
  userId: string;
  amountCents: number;
  note: string | null;
}): Promise<number> {
  await db.insert(billingLedger).values({
    id: nanoid(),
    userId: input.userId,
    kind: "adjustment",
    amountMicros: input.amountCents * MICROS_PER_CENT,
    reference: `adjustment:${nanoid()}`,
    note: input.note,
  });
  await evaluateBalanceWarnings(input.userId).catch((error) =>
    console.warn("[billing] balance warning check failed:", error),
  );
  return getBalanceCents(input.userId);
}

// --- Views for the UI ----------------------------------------------------------

export type BalanceOverview = {
  balanceCents: number;
  blocked: boolean;
  welcomeCreditCents: number;
  usage7dCents: number;
  dailyBurnCents: number | null;
  runwayDays: number | null;
  warnings: {
    days: number[];
    minCents: number;
    defaults: { days: number[]; minCents: number };
    thresholdsCents: number[];
  };
  topUp: { minCents: number; maxCents: number; presetsCents: number[] };
  entries: {
    id: string;
    kind: Exclude<BillingLedgerKind, "usage">;
    amountCents: number;
    createdAt: string;
    projectName: string | null;
    note: string | null;
  }[];
};

export async function getWarningsView(userId: string): Promise<BalanceOverview["warnings"]> {
  const state = await readBalanceState(userId);
  const settings = await readWarningSettings(userId);
  return {
    days: settings.days,
    minCents: settings.minCents,
    defaults: { days: [...DEFAULT_WARN_DAYS], minCents: DEFAULT_WARN_MIN_CENTS },
    thresholdsCents: warningLevels({
      dailyBurnMicros: state.dailyBurnMicros,
      days: settings.days,
      minMicros: settings.minCents * MICROS_PER_CENT,
      funded: state.funded,
    }).map(microsToCents),
  };
}

export async function getBalanceOverview(userId: string): Promise<BalanceOverview> {
  // Book missing starting credits first, so the entry list below shows them.
  await ensureWelcomeCredits(userId);
  const [state, warnings, billing, entries] = await Promise.all([
    readBalanceState(userId),
    getWarningsView(userId),
    getBillingSettings(),
    db
      .select({
        id: billingLedger.id,
        kind: billingLedger.kind,
        amountMicros: billingLedger.amountMicros,
        createdAt: billingLedger.createdAt,
        projectName: projects.name,
        note: billingLedger.note,
      })
      .from(billingLedger)
      .leftJoin(projects, eq(projects.id, billingLedger.projectId))
      .where(and(eq(billingLedger.userId, userId), ne(billingLedger.kind, "usage")))
      .orderBy(desc(billingLedger.createdAt))
      .limit(30),
  ]);
  const daily = state.dailyBurnMicros;
  return {
    balanceCents: microsToCents(state.balanceMicros),
    blocked: state.balanceMicros <= 0,
    welcomeCreditCents: billing.welcomeCreditCents,
    usage7dCents: microsToCents(state.usage7dMicros),
    dailyBurnCents: daily === null ? null : microsToCents(daily),
    runwayDays:
      daily && daily > 0 ? Math.max(0, Math.round((state.balanceMicros / daily) * 10) / 10) : null,
    warnings,
    topUp: { ...TOP_UP_LIMITS, presetsCents: [...TOP_UP_LIMITS.presetsCents] },
    entries: entries.map((entry) => ({
      id: entry.id,
      kind: entry.kind as Exclude<BillingLedgerKind, "usage">,
      amountCents: microsToCents(entry.amountMicros),
      createdAt: new Date(entry.createdAt).toISOString(),
      projectName: entry.projectName,
      note: entry.note,
    })),
  };
}

export type ClientUsage = {
  period: string;
  periods: string[];
  totalCents: number;
  sites: {
    projectId: string;
    projectName: string;
    runs: number;
    costCents: number;
    members: {
      userId: string | null;
      name: string;
      email: string | null;
      role: "admin" | "editor" | "client" | null;
      runs: number;
      costCents: number;
    }[];
  }[];
};

/**
 * What an admin's clients used in one month, per website and person, at the
 * amounts that were deducted from the admin's balance.
 */
export async function usageByClient(
  userId: string,
  period: string = billingPeriodOf(new Date()),
): Promise<ClientUsage> {
  const { from, until } = billingPeriodRange(period);
  const usageOfAdmin = and(eq(billingLedger.userId, userId), eq(billingLedger.kind, "usage"));
  const [rows, periodRows] = await Promise.all([
    db
      .select({
        projectId: billingLedger.projectId,
        projectName: sql<string>`coalesce(max(${projects.name}), '(deleted website)')`,
        runUserId: billingLedger.runUserId,
        name: sql<string | null>`max(${user.name})`,
        email: sql<string | null>`max(${user.email})`,
        role: sql<"admin" | "editor" | "client" | null>`max(${projectMembers.role})`,
        runs: sql<number>`count(*)::int`,
        micros: sql<number>`coalesce(-sum(${billingLedger.amountMicros}), 0)::double precision`,
      })
      .from(billingLedger)
      .leftJoin(projects, eq(projects.id, billingLedger.projectId))
      .leftJoin(user, eq(user.id, billingLedger.runUserId))
      .leftJoin(
        projectMembers,
        and(
          eq(projectMembers.projectId, billingLedger.projectId),
          eq(projectMembers.userId, billingLedger.runUserId),
        ),
      )
      .where(
        and(usageOfAdmin, gte(billingLedger.createdAt, from), lt(billingLedger.createdAt, until)),
      )
      .groupBy(billingLedger.projectId, billingLedger.runUserId),
    db
      .selectDistinct({
        period: sql<string>`to_char(${billingLedger.createdAt} at time zone 'UTC', 'YYYY-MM')`,
      })
      .from(billingLedger)
      .where(usageOfAdmin),
  ]);

  const sites = new Map<string, ClientUsage["sites"][number] & { micros: number }>();
  for (const row of rows) {
    const projectId = row.projectId ?? "";
    let site = sites.get(projectId);
    if (!site) {
      site = {
        projectId,
        projectName: row.projectName,
        runs: 0,
        costCents: 0,
        micros: 0,
        members: [],
      };
      sites.set(projectId, site);
    }
    site.runs += row.runs;
    site.micros += row.micros;
    site.members.push({
      userId: row.runUserId,
      name: row.name ?? "(removed user)",
      email: row.email,
      role: row.role,
      runs: row.runs,
      costCents: microsToCents(row.micros),
    });
  }
  const siteList = [...sites.values()]
    .map(({ micros, ...site }) => ({
      ...site,
      costCents: microsToCents(micros),
      members: site.members.sort(
        (a, b) => b.costCents - a.costCents || a.name.localeCompare(b.name),
      ),
    }))
    .sort((a, b) => a.projectName.localeCompare(b.projectName));
  const current = billingPeriodOf(new Date());
  const periods = [...new Set([current, ...periodRows.map((row) => row.period)])].sort().reverse();
  return {
    period,
    periods,
    totalCents: microsToCents([...sites.values()].reduce((sum, site) => sum + site.micros, 0)),
    sites: siteList,
  };
}
