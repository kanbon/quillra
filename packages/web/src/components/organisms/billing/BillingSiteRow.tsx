import { useState } from "react";
import { Button } from "@/components/atoms/Button";
import { SiteBudgetForm } from "@/components/organisms/billing/SiteBudgetForm";
import { useT } from "@/i18n/i18n";
import { apiJson } from "@/lib/api";
import type { BillingSite, BillingSiteActivation } from "@/lib/billing";
import { cn } from "@/lib/cn";

type ActivateResponse = {
  activation: BillingSiteActivation & { projectId: string };
};

type Tone = "neutral" | "good" | "warn" | "bad";

const TONES: Record<Tone, string> = {
  neutral: "bg-neutral-100 text-neutral-600",
  good: "bg-green-100 text-green-700",
  warn: "bg-amber-100 text-amber-700",
  bad: "bg-red-100 text-red-700",
};

/** The first-fee state of a website as a label key and a colour. */
function firstFeeState(site: BillingSite): { key: string; tone: Tone } {
  switch (site.activation?.status) {
    case undefined:
      return { key: "billing.firstFeeNone", tone: "neutral" };
    case "pending":
      return { key: "billing.firstFeePending", tone: "warn" };
    case "open":
      return { key: "billing.firstFeeOpen", tone: "warn" };
    case "paid":
      return site.creditGranted
        ? { key: "billing.firstFeePaid", tone: "good" }
        : { key: "billing.firstFeePaidCreditPending", tone: "good" };
    case "payment_failed":
      return { key: "billing.firstFeeFailed", tone: "bad" };
    case "void":
      return { key: "billing.firstFeeVoid", tone: "neutral" };
    default:
      return { key: "billing.firstFeeError", tone: "bad" };
  }
}

/**
 * One website on the billing page: the state of its first monthly fee with
 * the matching action, and its usage and AI budget for the month.
 */
export function BillingSiteRow({
  site,
  amounts,
  onActivated,
  onSitesChanged,
}: {
  site: BillingSite;
  /** The website fee and the free credit, already formatted. */
  amounts: { fee: string; credit: string };
  onActivated: (activation: BillingSiteActivation) => void;
  onSitesChanged: (sites: BillingSite[]) => void;
}) {
  const { t } = useT();
  const [charging, setCharging] = useState(false);
  const [chargeError, setChargeError] = useState<string | null>(null);

  const status = site.activation?.status ?? null;
  const state = firstFeeState(site);
  const canCharge = status === null || status === "error";
  const payUrl =
    status === "open" || status === "pending" || status === "payment_failed"
      ? (site.activation?.hostedInvoiceUrl ?? null)
      : null;

  async function charge() {
    const confirmKey = site.creditGranted
      ? "billing.firstFeeConfirmOnly"
      : "billing.firstFeeConfirm";
    if (!window.confirm(t(confirmKey, { ...amounts, name: site.projectName }))) {
      return;
    }
    setCharging(true);
    setChargeError(null);
    try {
      const { activation } = await apiJson<ActivateResponse>(
        `/api/billing/sites/${encodeURIComponent(site.projectId)}/activate`,
        { method: "POST", body: "{}" },
      );
      onActivated({ status: activation.status, hostedInvoiceUrl: activation.hostedInvoiceUrl });
    } catch (e) {
      setChargeError(
        e instanceof Error && e.message ? e.message : t("billing.firstFeeChargeError"),
      );
    } finally {
      setCharging(false);
    }
  }

  return (
    <li className="px-4 py-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="min-w-0 truncate text-sm font-semibold text-neutral-900">
          {site.projectName}
        </h3>
        <span
          className={cn(
            "inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide",
            TONES[state.tone],
          )}
        >
          {t(state.key)}
        </span>
        {site.budgetReached && (
          <span
            className={cn(
              "inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide",
              TONES.bad,
            )}
          >
            {t("billing.budgetReachedBadge")}
          </span>
        )}
      </div>

      {!(status === "paid" && site.creditGranted) && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
          {canCharge && (
            <Button
              variant={status === "error" ? "outline" : "primary"}
              disabled={charging}
              onClick={() => void charge()}
              aria-describedby={`billing-site-${site.projectId}-fee-help`}
            >
              {charging
                ? t("billing.firstFeeCharging")
                : status === "error"
                  ? t("billing.firstFeeRetry")
                  : site.creditGranted
                    ? t("billing.firstFeeChargeOnly")
                    : t("billing.firstFeeCharge")}
            </Button>
          )}
          {payUrl && (
            <a
              href={payUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center rounded-md border border-neutral-300 bg-white px-4 py-2 text-sm font-medium text-neutral-900 transition-colors hover:bg-neutral-50"
            >
              {t("billing.firstFeePayInvoice")}
            </a>
          )}
          <p
            id={`billing-site-${site.projectId}-fee-help`}
            className="min-w-0 flex-1 basis-56 text-[12px] leading-snug text-neutral-500"
          >
            {t(helpKey(), amounts)}
          </p>
        </div>
      )}
      {chargeError && (
        <p role="alert" className="mt-2 text-[13px] text-red-600">
          {chargeError}
        </p>
      )}

      <SiteBudgetForm site={site} onSaved={onSitesChanged} />
    </li>
  );

  function helpKey(): string {
    if (status === null) {
      return site.creditGranted ? "billing.firstFeeNoneCreditedHelp" : "billing.firstFeeNoneHelp";
    }
    if (status === "error") return "billing.firstFeeErrorHelp";
    if (status === "payment_failed") return "billing.firstFeeFailedHelp";
    if (status === "void") return "billing.firstFeeVoidHelp";
    if (status === "paid") return "billing.firstFeePaidCreditPendingHelp";
    return "billing.firstFeeOpenHelp";
  }
}
