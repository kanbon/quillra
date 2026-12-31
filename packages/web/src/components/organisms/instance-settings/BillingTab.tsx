/**
 * Owner settings for billing site admins through Stripe: the Stripe keys,
 * the switch, prices, the free credit per new website, the exchange rate
 * and tax, plus an overview of who pays with each admin's prepaid balance,
 * a form to add or remove credit, and a manual invoice run for the month
 * that just ended.
 *
 * The settings are ordinary instance settings: read from the status the
 * page shell fetched and written through /api/setup/save like every other
 * tab. An empty price or rate field removes the stored value, so the
 * server falls back to its default (or to the ECB rate).
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/atoms/Button";
import { Input } from "@/components/atoms/Input";
import { Spinner } from "@/components/atoms/Spinner";
import { Switch } from "@/components/atoms/Switch";
import { CopyField } from "@/components/molecules/CopyField";
import { InvoiceStatusBadge } from "@/components/molecules/InvoiceStatusBadge";
import { SecretField, type SecretStatus } from "@/components/molecules/SecretField";
import { useT } from "@/i18n/i18n";
import { apiJson } from "@/lib/api";
import {
  BILLING_ADMIN_QUERY_KEY,
  type BillingAdminOverview,
  type BillingRunResult,
  centsToEurInput,
  formatBillingPeriod,
  formatEurCents,
  formatPercent,
} from "@/lib/billing";
import { AdminCreditForm } from "./AdminCreditForm";
import { getStatus, type StatusResponse } from "./types";

type Props = {
  status: StatusResponse | null;
  onSaved: () => void;
};

const WEBHOOK_EVENTS = [
  "checkout.session.completed",
  "invoice.paid",
  "invoice.payment_failed",
  "invoice.voided",
] as const;

/** Server defaults, shown as placeholders while a field is empty. */
const DEFAULT_SITE_FEE_EUR = "14";
const DEFAULT_WELCOME_CREDIT_EUR = "20";

const LABEL_CLASS =
  "mb-1.5 block text-[12px] font-semibold uppercase tracking-wider text-neutral-600";

function settingsFrom(status: StatusResponse | null) {
  return {
    enabled: status?.values.BILLING_ENABLED?.value === "true",
    automaticTax: status?.values.BILLING_AUTOMATIC_TAX?.value === "true",
    siteFee: status?.values.BILLING_SITE_FEE_EUR?.value ?? "",
    welcomeCredit: status?.values.BILLING_WELCOME_CREDIT_EUR?.value ?? "",
    markup: status?.values.BILLING_AI_MARKUP_PERCENT?.value ?? "",
    rate: status?.values.BILLING_USD_EUR_RATE?.value ?? "",
  };
}

/** Empty is valid and means "use the default". Accepts a decimal comma. */
function parseAmount(raw: string): number | null {
  const value = Number(raw.trim().replace(",", "."));
  return Number.isFinite(value) ? value : null;
}

function isValidAmount(raw: string, allowZero: boolean): boolean {
  if (raw.trim() === "") return true;
  const value = parseAmount(raw);
  return value !== null && (allowZero ? value >= 0 : value > 0);
}

function normalizeAmount(raw: string): string | null {
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed.replace(",", ".");
}

export function BillingTab({ status, onSaved }: Props) {
  const { t, language } = useT();
  const queryClient = useQueryClient();
  const previous = settingsFrom(status);

  const [enabled, setEnabled] = useState(previous.enabled);
  const [automaticTax, setAutomaticTax] = useState(previous.automaticTax);
  const [siteFee, setSiteFee] = useState(previous.siteFee);
  const [welcomeCredit, setWelcomeCredit] = useState(previous.welcomeCredit);
  const [markup, setMarkup] = useState(previous.markup);
  const [rate, setRate] = useState(previous.rate);
  const [secretEditing, setSecretEditing] = useState(false);
  const [secretDraft, setSecretDraft] = useState("");
  const [webhookEditing, setWebhookEditing] = useState(false);
  const [webhookDraft, setWebhookDraft] = useState("");

  const [saving, setSaving] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [runResult, setRunResult] = useState<BillingRunResult | null>(null);
  const [runError, setRunError] = useState<string | null>(null);

  const overviewQ = useQuery({
    queryKey: BILLING_ADMIN_QUERY_KEY,
    queryFn: () => apiJson<BillingAdminOverview>("/api/billing/admin/overview"),
  });
  const overview = overviewQ.data;

  // Resync when the parent refetches (the first load, or after a save).
  const seenStatus = useRef(status);
  useEffect(() => {
    if (!status || seenStatus.current === status) return;
    seenStatus.current = status;
    const next = settingsFrom(status);
    setEnabled(next.enabled);
    setAutomaticTax(next.automaticTax);
    setSiteFee(next.siteFee);
    setWelcomeCredit(next.welcomeCredit);
    setMarkup(next.markup);
    setRate(next.rate);
    setSecretEditing(false);
    setSecretDraft("");
    setWebhookEditing(false);
    setWebhookDraft("");
  }, [status]);

  const siteFeeValid = isValidAmount(siteFee, true);
  const welcomeCreditValid = isValidAmount(welcomeCredit, true);
  const markupValid = isValidAmount(markup, true);
  const rateValid = isValidAmount(rate, false);
  const formValid = siteFeeValid && welcomeCreditValid && markupValid && rateValid;

  function buildPayload(): Record<string, string | null> {
    const values: Record<string, string | null> = {};
    if (secretEditing && secretDraft.trim()) values.STRIPE_SECRET_KEY = secretDraft.trim();
    if (webhookEditing && webhookDraft.trim()) values.STRIPE_WEBHOOK_SECRET = webhookDraft.trim();
    if (enabled !== previous.enabled) values.BILLING_ENABLED = enabled ? "true" : "false";
    if (automaticTax !== previous.automaticTax) {
      values.BILLING_AUTOMATIC_TAX = automaticTax ? "true" : "false";
    }
    if (siteFee.trim() !== previous.siteFee) values.BILLING_SITE_FEE_EUR = normalizeAmount(siteFee);
    if (welcomeCredit.trim() !== previous.welcomeCredit) {
      values.BILLING_WELCOME_CREDIT_EUR = normalizeAmount(welcomeCredit);
    }
    if (markup.trim() !== previous.markup) {
      values.BILLING_AI_MARKUP_PERCENT = normalizeAmount(markup);
    }
    if (rate.trim() !== previous.rate) values.BILLING_USD_EUR_RATE = normalizeAmount(rate);
    return values;
  }

  async function save() {
    if (!formValid) return;
    setSaving(true);
    setFlash(null);
    try {
      await apiJson("/api/setup/save", {
        method: "POST",
        body: JSON.stringify({ values: buildPayload() }),
      });
      setFlash(t("instanceSettings.savedFlash"));
      onSaved();
      await queryClient.invalidateQueries({ queryKey: BILLING_ADMIN_QUERY_KEY });
    } catch (e) {
      setFlash(e instanceof Error ? e.message : t("billingSettings.saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  async function runInvoices() {
    if (!window.confirm(t("billingSettings.runConfirm"))) return;
    setRunning(true);
    setRunResult(null);
    setRunError(null);
    try {
      const result = await apiJson<BillingRunResult>("/api/billing/admin/run", {
        method: "POST",
        body: "{}",
      });
      setRunResult(result);
      await queryClient.invalidateQueries({ queryKey: BILLING_ADMIN_QUERY_KEY });
    } catch (e) {
      setRunError(e instanceof Error ? e.message : t("billingSettings.runFailed"));
    } finally {
      setRunning(false);
    }
  }

  const webhookUrl = `${window.location.origin}/api/billing/webhook`;
  const estimateMonth = overview ? formatBillingPeriod(overview.period, language) : "";

  return (
    <div className="space-y-8">
      <div>
        <h2 className="text-lg font-semibold tracking-tight text-neutral-900">
          {t("instanceSettings.tabBilling")}
        </h2>
        <p className="mt-1 text-sm leading-relaxed text-neutral-500">
          {t("billingSettings.intro")}
        </p>
      </div>

      {overview && previous.enabled && !overview.stripeConfigured && (
        <Warning>{t("billingSettings.warnNoKey")}</Warning>
      )}
      {overview?.enabled && !overview.webhookConfigured && (
        <Warning>{t("billingSettings.warnNoWebhook")}</Warning>
      )}

      <SecretField
        label={t("billingSettings.stripeSecretKey")}
        name="STRIPE_SECRET_KEY"
        status={getStatus(status, "STRIPE_SECRET_KEY") as SecretStatus}
        draft={secretDraft}
        onDraftChange={setSecretDraft}
        editing={secretEditing}
        onStartEdit={() => setSecretEditing(true)}
        onCancelEdit={() => {
          setSecretEditing(false);
          setSecretDraft("");
        }}
        placeholder="sk_live_…"
        helpText={t("billingSettings.stripeSecretKeyHelp")}
        docsHref="https://dashboard.stripe.com/apikeys"
        docsLabel={t("billingSettings.stripeKeysLink")}
      />

      <div className="space-y-2">
        <label htmlFor="billing-webhook-url" className={LABEL_CLASS}>
          {t("billingSettings.webhookTitle")}
        </label>
        <CopyField id="billing-webhook-url" value={webhookUrl} />
        <p className="text-[11px] leading-snug text-neutral-500">
          {t("billingSettings.webhookHelp")}
        </p>
        <ul className="flex flex-wrap gap-1.5">
          {WEBHOOK_EVENTS.map((event) => (
            <li
              key={event}
              className="rounded-md bg-neutral-100 px-2 py-0.5 font-mono text-[11px] text-neutral-700"
            >
              {event}
            </li>
          ))}
        </ul>
      </div>

      <SecretField
        label={t("billingSettings.webhookSecret")}
        name="STRIPE_WEBHOOK_SECRET"
        status={getStatus(status, "STRIPE_WEBHOOK_SECRET") as SecretStatus}
        draft={webhookDraft}
        onDraftChange={setWebhookDraft}
        editing={webhookEditing}
        onStartEdit={() => setWebhookEditing(true)}
        onCancelEdit={() => {
          setWebhookEditing(false);
          setWebhookDraft("");
        }}
        placeholder="whsec_…"
        helpText={t("billingSettings.webhookSecretHelp")}
      />

      <SwitchRow
        id="billing-enabled"
        label={t("billingSettings.enableLabel")}
        help={t("billingSettings.enableHelp")}
        checked={enabled}
        onChange={setEnabled}
      />

      <div className="grid gap-4 sm:grid-cols-2">
        <AmountField
          id="billing-site-fee"
          label={t("billingSettings.siteFeeLabel")}
          value={siteFee}
          onChange={setSiteFee}
          placeholder={
            overview ? String(overview.pricing.siteFeeCents / 100) : DEFAULT_SITE_FEE_EUR
          }
          help={t("billingSettings.siteFeeHelp")}
          error={siteFeeValid ? null : t("billingSettings.invalidAmount")}
        />
        <AmountField
          id="billing-welcome-credit"
          label={t("billingSettings.welcomeCreditLabel")}
          value={welcomeCredit}
          onChange={setWelcomeCredit}
          placeholder={
            overview
              ? centsToEurInput(overview.pricing.welcomeCreditCents)
              : DEFAULT_WELCOME_CREDIT_EUR
          }
          help={t("billingSettings.welcomeCreditHelp")}
          error={welcomeCreditValid ? null : t("billingSettings.invalidAmount")}
        />
        <AmountField
          id="billing-markup"
          label={t("billingSettings.markupLabel")}
          value={markup}
          onChange={setMarkup}
          placeholder={overview ? String(overview.pricing.aiMarkupPercent) : undefined}
          help={t("billingSettings.markupHelp")}
          error={markupValid ? null : t("billingSettings.invalidAmount")}
        />
        <div>
          <AmountField
            id="billing-rate"
            label={t("billingSettings.rateLabel")}
            value={rate}
            onChange={setRate}
            placeholder="0.92"
            help={t("billingSettings.rateHelp")}
            error={rateValid ? null : t("billingSettings.invalidRate")}
          />
        </div>
      </div>

      <SwitchRow
        id="billing-automatic-tax"
        label={t("billingSettings.automaticTaxLabel")}
        help={t("billingSettings.automaticTaxHelp")}
        checked={automaticTax}
        onChange={setAutomaticTax}
      />

      <div className="flex items-center justify-between border-t border-neutral-100 pt-4">
        <Button type="button" onClick={() => void save()} disabled={saving || !formValid}>
          {saving ? t("instanceSettings.saving") : t("instanceSettings.saveChanges")}
        </Button>
        {flash && <p className="text-sm text-neutral-500">{flash}</p>}
      </div>

      <section>
        <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-neutral-500">
          {t("billingSettings.adminsTitle")}
        </h3>
        {overviewQ.isPending ? (
          <div className="flex items-center justify-center py-8">
            <Spinner className="size-5" />
          </div>
        ) : overviewQ.isError || !overview ? (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-[12px] text-red-700">
            {t("billingSettings.overviewError")}
          </div>
        ) : overview.admins.length === 0 ? (
          <div className="rounded-lg border border-dashed border-neutral-200 bg-neutral-50 px-4 py-8 text-center text-[12px] text-neutral-400">
            {t("billingSettings.adminsEmpty")}
          </div>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-neutral-200 bg-white">
            <table className="w-full min-w-[640px] border-collapse text-[12px]">
              <thead className="bg-neutral-50/60 text-[10px] font-semibold uppercase tracking-wider text-neutral-500">
                <tr>
                  <th className="px-3 py-2 text-left">{t("billingSettings.colAdmin")}</th>
                  <th className="px-3 py-2 text-right">{t("billingSettings.colWebsites")}</th>
                  <th className="px-3 py-2 text-left">{t("billingSettings.colPaymentMethod")}</th>
                  <th className="px-3 py-2 text-right">{t("billingSettings.colBalance")}</th>
                  <th className="px-3 py-2 text-right">
                    {t("billingSettings.colEstimate", { month: estimateMonth })}
                  </th>
                  <th className="px-3 py-2 text-left">{t("billingSettings.colLatestInvoice")}</th>
                </tr>
              </thead>
              <tbody>
                {overview.admins.map((admin) => {
                  const latest = admin.invoices[0];
                  return (
                    <tr key={admin.userId} className="border-t border-neutral-100">
                      <td className="px-3 py-2 align-top">
                        <p className="truncate font-medium text-neutral-900">{admin.name}</p>
                        {admin.email !== admin.name && (
                          <p className="truncate text-[11px] text-neutral-500">{admin.email}</p>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right align-top tabular-nums text-neutral-800">
                        {admin.sites}
                      </td>
                      <td className="px-3 py-2 align-top">
                        {admin.hasPaymentMethod ? (
                          <span className="text-neutral-800">{t("common.yes")}</span>
                        ) : (
                          <span className="font-medium text-amber-700">{t("common.no")}</span>
                        )}
                      </td>
                      <td
                        className={
                          admin.balanceCents <= 0
                            ? "px-3 py-2 text-right align-top tabular-nums font-medium text-red-700"
                            : "px-3 py-2 text-right align-top tabular-nums font-medium text-neutral-900"
                        }
                      >
                        {formatEurCents(admin.balanceCents, language)}
                      </td>
                      <td className="px-3 py-2 text-right align-top tabular-nums font-medium text-neutral-900">
                        {formatEurCents(admin.estimate.totalCents, language)}
                      </td>
                      <td className="px-3 py-2 align-top">
                        {latest ? (
                          <span className="inline-flex flex-wrap items-center gap-1.5">
                            <InvoiceStatusBadge status={latest.status} />
                            <span className="text-[11px] text-neutral-500">
                              {formatBillingPeriod(latest.period, language)}
                            </span>
                          </span>
                        ) : (
                          <span className="text-neutral-300">-</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {overview && (
          <p className="mt-2 text-[11px] leading-snug text-neutral-400">
            {t("billingSettings.pricingFootnote", {
              fee: formatEurCents(overview.pricing.siteFeeCents, language),
              markup: formatPercent(overview.pricing.aiMarkupPercent, language),
            })}
          </p>
        )}
      </section>

      {overview && overview.admins.length > 0 && (
        <section>
          <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-neutral-500">
            {t("billingSettings.creditTitle")}
          </h3>
          <p className="mb-3 text-[12px] leading-snug text-neutral-500">
            {t("billingSettings.creditHelp")}
          </p>
          <AdminCreditForm admins={overview.admins} />
        </section>
      )}

      <section>
        <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-neutral-500">
          {t("billingSettings.runTitle")}
        </h3>
        <p className="mb-3 text-[12px] leading-snug text-neutral-500">
          {t("billingSettings.runHelp")}
        </p>
        <Button
          type="button"
          variant="outline"
          onClick={() => void runInvoices()}
          disabled={running}
        >
          {running ? t("billingSettings.running") : t("billingSettings.runButton")}
        </Button>
        {runResult && (
          <output className="mt-3 block text-[13px] text-neutral-700">
            {runResult.skipped === "disabled"
              ? t("billingSettings.runSkipped")
              : t("billingSettings.runResult", {
                  month: formatBillingPeriod(runResult.period, language),
                  invoiced: runResult.invoiced,
                  alreadyInvoiced: runResult.alreadyInvoiced,
                  failed: runResult.failed,
                })}
          </output>
        )}
        {runError && (
          <p role="alert" className="mt-3 text-[13px] text-red-600">
            {runError}
          </p>
        )}
      </section>
    </div>
  );
}

function Warning({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] leading-snug text-amber-800">
      {children}
    </p>
  );
}

function SwitchRow({
  id,
  label,
  help,
  checked,
  onChange,
}: {
  id: string;
  label: string;
  help: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4 rounded-xl border border-neutral-200 bg-white p-3">
      <div className="min-w-0 flex-1">
        <p id={id} className="text-sm font-semibold text-neutral-900">
          {label}
        </p>
        <p className="mt-0.5 text-[12px] leading-snug text-neutral-500">{help}</p>
      </div>
      <div className="pt-0.5">
        <Switch checked={checked} onChange={onChange} labelledBy={id} />
      </div>
    </div>
  );
}

function AmountField({
  id,
  label,
  value,
  onChange,
  placeholder,
  help,
  error,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  help: string;
  error: string | null;
}) {
  return (
    <div>
      <label htmlFor={id} className={LABEL_CLASS}>
        {label}
      </label>
      <Input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        inputMode="decimal"
        aria-invalid={error !== null}
        aria-describedby={`${id}-help`}
      />
      <p
        id={`${id}-help`}
        className={
          error
            ? "mt-1 text-[11px] leading-snug text-red-600"
            : "mt-1 text-[11px] leading-snug text-neutral-500"
        }
      >
        {error ?? help}
      </p>
    </div>
  );
}
