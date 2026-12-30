/**
 * A team member's own billing: what it costs, whether a payment method is
 * saved, the running month's estimate and past invoices. Saving a card and
 * managing invoices happen on Stripe's hosted pages; this component only
 * redirects there and reads the result back from the API.
 */

import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Button } from "@/components/atoms/Button";
import { Spinner } from "@/components/atoms/Spinner";
import { BillingEstimateTable } from "@/components/organisms/billing/BillingEstimateTable";
import { BillingInvoicesTable } from "@/components/organisms/billing/BillingInvoicesTable";
import { useBilling } from "@/hooks/useBilling";
import { useT } from "@/i18n/i18n";
import { apiJson } from "@/lib/api";
import { formatEurCents, formatPercent } from "@/lib/billing";
import { cn } from "@/lib/cn";

type ReturnNotice = "saved" | "cancelled";

/** Stripe confirms a saved card by webhook, which can trail the redirect. */
const SAVED_POLL_MS = 2000;
const SAVED_POLL_ATTEMPTS = 8;

export function BillingOverview() {
  const { t, language } = useT();
  const { data, isPending, isError, refetch } = useBilling();
  const [searchParams, setSearchParams] = useSearchParams();
  const [notice, setNotice] = useState<ReturnNotice | null>(null);
  const [redirecting, setRedirecting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Keep the notice in state and drop the parameter, so a reload or a
  // shared link does not repeat it.
  const returnParam = searchParams.get("billing");
  useEffect(() => {
    if (returnParam === null) return;
    if (returnParam === "saved" || returnParam === "cancelled") setNotice(returnParam);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("billing");
        return next;
      },
      { replace: true },
    );
  }, [returnParam, setSearchParams]);

  const waitingForCard = notice === "saved" && data?.billable === true && !data.hasPaymentMethod;
  useEffect(() => {
    if (!waitingForCard) return;
    let attempts = 0;
    const timer = window.setInterval(() => {
      attempts += 1;
      void refetch();
      if (attempts >= SAVED_POLL_ATTEMPTS) window.clearInterval(timer);
    }, SAVED_POLL_MS);
    return () => window.clearInterval(timer);
  }, [waitingForCard, refetch]);

  async function openStripe(path: "/api/billing/payment-method" | "/api/billing/portal") {
    setRedirecting(true);
    setActionError(null);
    try {
      const { url } = await apiJson<{ url: string }>(path, { method: "POST", body: "{}" });
      window.location.assign(url);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : t("billing.stripeError"));
      setRedirecting(false);
    }
  }

  if (isPending) {
    return (
      <div className="flex items-center justify-center py-16">
        <Spinner className="size-5" />
      </div>
    );
  }

  if (isError) {
    return (
      <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-red-700">
        <p>{t("billing.loadError")}</p>
        <button
          type="button"
          onClick={() => void refetch()}
          className="mt-2 text-xs font-medium underline underline-offset-2"
        >
          {t("common.retry")}
        </button>
      </div>
    );
  }

  const pricingVars = {
    fee: formatEurCents(data.pricing.siteFeeCents, language),
    markup: formatPercent(data.pricing.aiMarkupPercent, language),
  };

  if (!data.enabled) {
    return (
      <section className="rounded-2xl border border-neutral-200 bg-white p-6 shadow-sm">
        <h2 className="text-[15px] font-semibold text-neutral-900">
          {t("billing.notEnabledTitle")}
        </h2>
        <p className="mt-1 text-sm leading-relaxed text-neutral-600">
          {t("billing.notEnabledBody")}
        </p>
      </section>
    );
  }

  if (!data.billable) {
    // With billing on, only the instance owner is exempt.
    return (
      <section className="rounded-2xl border border-neutral-200 bg-white p-6 shadow-sm">
        <h2 className="text-[15px] font-semibold text-neutral-900">{t("billing.ownerTitle")}</h2>
        <p className="mt-1 text-sm leading-relaxed text-neutral-600">
          {t("billing.ownerBody", pricingVars)}
        </p>
        <Link
          to="/admin?tab=billing"
          className="mt-3 inline-block text-[13px] font-medium text-brand hover:underline"
        >
          {t("billing.ownerSettingsLink")}
        </Link>
      </section>
    );
  }

  return (
    <div className="space-y-6">
      {notice && (
        <output
          className={cn(
            "block rounded-lg border px-4 py-3 text-[13px]",
            notice === "saved"
              ? "border-green-200 bg-green-50 text-green-800"
              : "border-neutral-200 bg-white text-neutral-700",
          )}
        >
          {notice === "cancelled"
            ? t("billing.noticeCancelled")
            : waitingForCard
              ? t("billing.noticeSavedPending")
              : t("billing.noticeSaved")}
        </output>
      )}

      <section className="rounded-2xl border border-neutral-200 bg-white p-6 shadow-sm">
        <h2 className="text-[15px] font-semibold text-neutral-900">{t("billing.pricingTitle")}</h2>
        <p className="mt-1 text-sm leading-relaxed text-neutral-600">
          {t("billing.pricingBody", pricingVars)} {t("billing.pricingActive")}
        </p>
      </section>

      <section className="rounded-2xl border border-neutral-200 bg-white p-6 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold text-neutral-900">
              {t("billing.paymentTitle")}
            </h2>
            <p className="mt-1 text-sm leading-relaxed text-neutral-600">
              {data.hasPaymentMethod ? t("billing.paymentOnFile") : t("billing.paymentMissing")}
            </p>
            {data.hasPaymentMethod && (
              <p className="mt-1 text-[12px] leading-snug text-neutral-500">
                {t("billing.manageBillingHelp")}
              </p>
            )}
          </div>
          {data.hasPaymentMethod ? (
            <Button
              variant="outline"
              disabled={redirecting}
              onClick={() => void openStripe("/api/billing/portal")}
            >
              {redirecting ? t("billing.redirecting") : t("billing.manageBilling")}
            </Button>
          ) : (
            <Button
              disabled={redirecting}
              onClick={() => void openStripe("/api/billing/payment-method")}
            >
              {redirecting ? t("billing.redirecting") : t("billing.addPaymentMethod")}
            </Button>
          )}
        </div>
        {actionError && (
          <p role="alert" className="mt-3 text-[13px] text-red-600">
            {actionError}
          </p>
        )}
      </section>

      {data.estimate && <BillingEstimateTable estimate={data.estimate} />}
      <BillingInvoicesTable invoices={data.invoices} />
    </div>
  );
}
