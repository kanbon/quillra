/**
 * A site admin's own billing. AI usage is paid from a prepaid balance, so
 * the balance, its warnings and the usage per website come first. Below
 * them sits everything about the monthly website fee: the saved payment
 * method, the running month's estimate and past invoices. Payments happen
 * on Stripe's hosted pages; this component only redirects there and reads
 * the result back from the API.
 */

import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Button } from "@/components/atoms/Button";
import { Spinner } from "@/components/atoms/Spinner";
import { BalanceCard } from "@/components/organisms/billing/BalanceCard";
import { BalanceEntriesList } from "@/components/organisms/billing/BalanceEntriesList";
import { BalanceWarningsForm } from "@/components/organisms/billing/BalanceWarningsForm";
import { BillingEstimateTable } from "@/components/organisms/billing/BillingEstimateTable";
import { BillingInvoicesTable } from "@/components/organisms/billing/BillingInvoicesTable";
import { BillingUsageSection } from "@/components/organisms/billing/BillingUsageSection";
import { useBilling } from "@/hooks/useBilling";
import { useT } from "@/i18n/i18n";
import { apiJson } from "@/lib/api";
import { formatEurCents, formatPercent } from "@/lib/billing";
import { cn } from "@/lib/cn";

type ReturnNotice = "saved" | "cancelled" | "topped-up";

function isReturnNotice(value: string): value is ReturnNotice {
  return value === "saved" || value === "cancelled" || value === "topped-up";
}

/** Stripe confirms a saved card by webhook, which can trail the redirect. */
const SAVED_POLL_MS = 2000;
const SAVED_POLL_ATTEMPTS = 8;

/** A top-up is credited by webhook too, a moment after the redirect. */
const TOP_UP_POLL_MS = 2000;
const TOP_UP_POLL_ATTEMPTS = 5;

/** The balance as first seen after returning from a top-up payment. */
type TopUpBaseline = { balanceCents: number; newestTopUpId: string | null };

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
    if (isReturnNotice(returnParam)) setNotice(returnParam);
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

  // After a top-up, remember the balance as first loaded and poll until the
  // credit shows: the balance went up or a newer top-up entry is listed.
  const [topUpBaseline, setTopUpBaseline] = useState<TopUpBaseline | null>(null);
  const balanceCents = data?.balance?.balanceCents ?? null;
  const newestTopUpId = data?.balance?.entries.find((entry) => entry.kind === "top_up")?.id ?? null;
  useEffect(() => {
    if (notice !== "topped-up" || balanceCents === null) return;
    setTopUpBaseline((current) => current ?? { balanceCents, newestTopUpId });
  }, [notice, balanceCents, newestTopUpId]);
  const topUpArrived =
    topUpBaseline !== null &&
    balanceCents !== null &&
    (balanceCents > topUpBaseline.balanceCents || newestTopUpId !== topUpBaseline.newestTopUpId);
  const waitingForTopUp = notice === "topped-up" && topUpBaseline !== null && !topUpArrived;
  useEffect(() => {
    if (!waitingForTopUp) return;
    let attempts = 0;
    const timer = window.setInterval(() => {
      attempts += 1;
      void refetch();
      if (attempts >= TOP_UP_POLL_ATTEMPTS) window.clearInterval(timer);
    }, TOP_UP_POLL_MS);
    return () => window.clearInterval(timer);
  }, [waitingForTopUp, refetch]);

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
            notice !== "cancelled"
              ? "border-green-200 bg-green-50 text-green-800"
              : "border-neutral-200 bg-white text-neutral-700",
          )}
        >
          {notice === "cancelled"
            ? t("billing.noticeCancelled")
            : notice === "topped-up"
              ? topUpArrived
                ? t("billing.noticeToppedUp")
                : t("billing.noticeToppedUpPending")
              : waitingForCard
                ? t("billing.noticeSavedPending")
                : t("billing.noticeSaved")}
        </output>
      )}

      {data.balance && (
        <>
          <BalanceCard balance={data.balance} pricing={data.pricing} />
          <BalanceWarningsForm warnings={data.balance.warnings} />
        </>
      )}
      <BillingUsageSection />
      {data.balance && <BalanceEntriesList entries={data.balance.entries} />}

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
