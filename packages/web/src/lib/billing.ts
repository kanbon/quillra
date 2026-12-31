/**
 * Shapes returned by the billing API (packages/api/src/routes/billing.ts)
 * and the formatters every billing surface shares. All amounts are net
 * euro cents. The monthly invoice covers the website fee only; AI usage
 * is deducted from the admin's prepaid balance.
 */
import type { Language } from "@/i18n/dictionaries";

export type BillingInvoiceStatus =
  "pending" | "open" | "paid" | "payment_failed" | "void" | "error";

export type BillingInvoice = {
  id: string;
  period: string;
  status: BillingInvoiceStatus;
  activeSites: number;
  totalCents: number;
  hostedInvoiceUrl: string | null;
};

export type BillingEstimateLine = {
  projectId: string;
  projectName: string;
  runs: number;
  aiCostUsd: number;
  siteFeeCents: number;
  aiFeeCents: number;
};

export type BillingEstimate = {
  period: string;
  /** Null when no exchange rate is available; AI charges are then zero. */
  usdToEurRate: number | null;
  activeSites: number;
  siteFeeCents: number;
  aiCostUsd: number;
  aiFeeCents: number;
  totalCents: number;
  lines: BillingEstimateLine[];
};

export type BillingPricing = {
  siteFeeCents: number;
  aiMarkupPercent: number;
};

export type BalanceWarnings = {
  /** Warn when the balance lasts only this many more days, e.g. [3, 1]. */
  days: number[];
  /** Fixed minimum that also triggers a warning. */
  minCents: number;
  defaults: { days: number[]; minCents: number };
  /** Balance levels that currently trigger a warning mail, highest first. */
  thresholdsCents: number[];
};

export type BalanceEntryKind = "welcome_credit" | "top_up" | "adjustment";

export type BalanceEntry = {
  id: string;
  kind: BalanceEntryKind;
  amountCents: number;
  createdAt: string;
  projectName: string | null;
  note: string | null;
};

export type BalanceTopUpLimits = {
  minCents: number;
  maxCents: number;
  presetsCents: number[];
};

/**
 * The first monthly fee of a website, charged when the website is created.
 * Its payment releases the free AI credit.
 */
export type BillingSiteActivation = {
  status: BillingInvoiceStatus;
  hostedInvoiceUrl: string | null;
};

/** A website this admin pays for: its first fee and its monthly AI budget. */
export type BillingSite = {
  projectId: string;
  projectName: string;
  /** Null while the first fee was never charged (a website older than billing). */
  activation: BillingSiteActivation | null;
  creditGranted: boolean;
  /** Null means no limit. The budget covers one calendar month (UTC). */
  monthlyBudgetCents: number | null;
  usedThisMonthCents: number;
  /** True when the AI assistant on this website is paused for the month. */
  budgetReached: boolean;
};

/** Upper limit of `PUT /api/billing/sites/:projectId/budget`. */
export const MAX_MONTHLY_BUDGET_CENTS = 10_000_000;

/** Seconds-scale polling after a payment whose result arrives by webhook. */
export const BILLING_WEBHOOK_POLL_MS = 2000;
export const BILLING_WEBHOOK_POLL_ATTEMPTS = 5;

/** `activation` of `POST /api/projects`: null when nothing was charged. */
export type CreatedProjectActivation = { status: BillingInvoiceStatus } | null;

export type BillingBalance = {
  /** May be negative. */
  balanceCents: number;
  /** True when AI runs are stopped until the admin tops up. */
  blocked: boolean;
  /** Free credit each new website adds. */
  welcomeCreditCents: number;
  usage7dCents: number;
  /** Null until 7 days of usage data exist. */
  dailyBurnCents: number | null;
  /** Null when `dailyBurnCents` is null or 0. */
  runwayDays: number | null;
  warnings: BalanceWarnings;
  topUp: BalanceTopUpLimits;
  entries: BalanceEntry[];
  /** The websites this admin pays for, sorted by name. */
  sites: BillingSite[];
};

export type BillingResponse = {
  enabled: boolean;
  billable: boolean;
  hasPaymentMethod: boolean;
  pricing: BillingPricing;
  estimate: BillingEstimate | null;
  /** Null in the same cases as `estimate`: the owner, or billing off. */
  balance: BillingBalance | null;
  invoices: BillingInvoice[];
};

export type BillingUsageRole = "admin" | "editor" | "client";

export type BillingUsageMember = {
  userId: string | null;
  name: string;
  email: string | null;
  role: BillingUsageRole | null;
  runs: number;
  costCents: number;
};

export type BillingUsageSite = {
  projectId: string;
  projectName: string;
  runs: number;
  costCents: number;
  members: BillingUsageMember[];
};

export type BillingUsageResponse = {
  period: string;
  /** Months that have usage, newest first. Always contains the current month. */
  periods: string[];
  totalCents: number;
  sites: BillingUsageSite[];
};

export type BillingAdminRow = {
  userId: string;
  name: string;
  email: string;
  hasPaymentMethod: boolean;
  sites: number;
  balanceCents: number;
  estimate: {
    activeSites: number;
    aiCostUsd: number;
    totalCents: number;
    usdToEurRate: number | null;
  };
  invoices: BillingInvoice[];
};

export type BillingAdminOverview = {
  enabled: boolean;
  stripeConfigured: boolean;
  webhookConfigured: boolean;
  pricing: BillingPricing & {
    welcomeCreditCents: number;
    fixedUsdToEurRate: number | null;
    automaticTax: boolean;
  };
  period: string;
  admins: BillingAdminRow[];
};

export type BillingRunResult = {
  period: string;
  skipped: "disabled" | null;
  invoiced: number;
  alreadyInvoiced: number;
  failed: number;
};

/** Query key of `GET /api/billing`, shared by the page and the account menu. */
export const BILLING_QUERY_KEY = ["billing"] as const;
export const BILLING_ADMIN_QUERY_KEY = ["billing", "admin-overview"] as const;
export const BILLING_USAGE_QUERY_KEY = ["billing", "usage"] as const;

/** Error code of `POST /api/projects` when a payment method is missing. */
export const BILLING_SETUP_REQUIRED = "billing-setup-required";

export function formatEurCents(cents: number, language: Language): string {
  return new Intl.NumberFormat(language, { style: "currency", currency: "EUR" }).format(
    cents / 100,
  );
}

export function formatUsd(amount: number, language: Language): string {
  return new Intl.NumberFormat(language, { style: "currency", currency: "USD" }).format(amount);
}

export function formatPercent(value: number, language: Language): string {
  return new Intl.NumberFormat(language, { maximumFractionDigits: 2 }).format(value);
}

export function formatExchangeRate(rate: number, language: Language): string {
  return new Intl.NumberFormat(language, {
    minimumFractionDigits: 4,
    maximumFractionDigits: 4,
  }).format(rate);
}

/** "2026-11" as "November 2026" in the UI language. Periods are UTC months. */
export function formatBillingPeriod(period: string, language: Language): string {
  const match = /^(\d{4})-(\d{2})$/.exec(period);
  if (!match) return period;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1));
  return new Intl.DateTimeFormat(language, {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
}

/**
 * A euro amount typed by a person ("25", "25,50", "25.5") as whole cents.
 * Null when it is empty, has more than two decimals or is no number.
 */
export function parseEurToCents(raw: string): number | null {
  const match = /^(-?)(\d+)(?:[.,](\d{1,2}))?$/.exec(raw.trim());
  if (!match) return null;
  const cents = Number(match[2]) * 100 + Number((match[3] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(cents)) return null;
  return match[1] === "-" && cents !== 0 ? -cents : cents;
}

/** Cents as an editable euro amount without a currency sign: 2000 is "20", 2050 is "20.50". */
export function centsToEurInput(cents: number): string {
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
}

/** A day count with at most one decimal, in the UI language. */
export function formatDayCount(days: number, language: Language): string {
  return new Intl.NumberFormat(language, { maximumFractionDigits: days < 10 ? 1 : 0 }).format(days);
}

/** "20,00 €, 12,00 € und 4,00 €": a list of amounts joined in the UI language. */
export function formatEurCentsList(cents: number[], language: Language): string {
  return new Intl.ListFormat(language, { style: "long", type: "conjunction" }).format(
    cents.map((value) => formatEurCents(value, language)),
  );
}
