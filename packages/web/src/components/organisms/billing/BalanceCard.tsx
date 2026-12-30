import { BalanceTopUpForm } from "@/components/organisms/billing/BalanceTopUpForm";
import { useT } from "@/i18n/i18n";
import {
  type BillingBalance,
  type BillingPricing,
  formatDayCount,
  formatEurCents,
  formatPercent,
} from "@/lib/billing";
import { cn } from "@/lib/cn";

/**
 * The prepaid balance that pays for AI usage: how much is left, whether the
 * AI is paused, how long the balance lasts at the current usage, and the
 * control to top it up.
 */
export function BalanceCard({
  balance,
  pricing,
}: {
  balance: BillingBalance;
  pricing: BillingPricing;
}) {
  const { t, language } = useT();
  const low = balance.blocked || balance.balanceCents <= 0;

  return (
    <section className="rounded-2xl border border-neutral-200 bg-white p-6 shadow-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-[15px] font-semibold text-neutral-900">{t("billing.balanceTitle")}</h2>
        <p
          className={cn(
            "text-[28px] font-semibold tabular-nums tracking-tight",
            low ? "text-red-700" : "text-neutral-900",
          )}
        >
          {formatEurCents(balance.balanceCents, language)}
        </p>
      </div>

      {balance.blocked && (
        <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-red-800">
          <p className="font-semibold">{t("billing.balanceBlockedTitle")}</p>
          <p className="mt-0.5 leading-snug">{t("billing.balanceBlockedBody")}</p>
        </div>
      )}

      <dl className="mt-4 grid gap-3 sm:grid-cols-2">
        <div className="rounded-lg border border-neutral-200 bg-neutral-50/60 px-4 py-3">
          <dt className="text-[10px] font-semibold uppercase tracking-wider text-neutral-500">
            {t("billing.runwayLabel")}
          </dt>
          <dd className="mt-1 text-sm font-medium text-neutral-900">{runwayText()}</dd>
        </div>
        <div className="rounded-lg border border-neutral-200 bg-neutral-50/60 px-4 py-3">
          <dt className="text-[10px] font-semibold uppercase tracking-wider text-neutral-500">
            {t("billing.usage7dLabel")}
          </dt>
          <dd className="mt-1 text-sm font-medium tabular-nums text-neutral-900">
            {formatEurCents(balance.usage7dCents, language)}
          </dd>
        </div>
      </dl>

      <p className="mt-4 text-[12px] leading-snug text-neutral-500">
        {t("billing.balanceModel", {
          markup: formatPercent(pricing.aiMarkupPercent, language),
          credit: formatEurCents(balance.welcomeCreditCents, language),
        })}
      </p>

      <div className="mt-5 border-t border-neutral-100 pt-5">
        <BalanceTopUpForm limits={balance.topUp} />
      </div>
    </section>
  );

  function runwayText(): string {
    if (balance.blocked || balance.balanceCents <= 0) return t("billing.runwayEmpty");
    if (balance.dailyBurnCents === null) return t("billing.runwayNoData");
    if (balance.runwayDays === null) return t("billing.runwayNoUsage");
    const days = formatDayCount(balance.runwayDays, language);
    return days === "1" ? t("billing.runwayOneDay") : t("billing.runwayDays", { days });
  }
}
