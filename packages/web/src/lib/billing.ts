/**
 * Shapes returned by the billing API (packages/api/src/routes/billing.ts)
 * and the formatters every billing surface shares. Charges are net euro
 * cents; the AI cost behind them is the API cost in US dollars.
 */
import type { Language } from "@/i18n/dictionaries";

export type BillingInvoiceStatus =
  | "pending"
  | "open"
  | "paid"
  | "payment_failed"
  | "void"
  | "error";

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

export type BillingResponse = {
  enabled: boolean;
  billable: boolean;
  hasPaymentMethod: boolean;
  pricing: BillingPricing;
  estimate: BillingEstimate | null;
  invoices: BillingInvoice[];
};

export type BillingAdminRow = {
  userId: string;
  name: string;
  email: string;
  hasPaymentMethod: boolean;
  sites: number;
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
