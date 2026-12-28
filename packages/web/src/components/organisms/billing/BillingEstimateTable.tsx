import { useT } from "@/i18n/i18n";
import {
  type BillingEstimate,
  formatBillingPeriod,
  formatEurCents,
  formatExchangeRate,
  formatUsd,
} from "@/lib/billing";

/** The running month's charge so far, one row per active website. */
export function BillingEstimateTable({ estimate }: { estimate: BillingEstimate }) {
  const { t, language } = useT();
  const month = formatBillingPeriod(estimate.period, language);

  return (
    <section className="rounded-2xl border border-neutral-200 bg-white p-6 shadow-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-[15px] font-semibold text-neutral-900">
          {t("billing.estimateTitle", { month })}
        </h2>
        <p className="text-xl font-semibold tabular-nums tracking-tight text-neutral-900">
          {formatEurCents(estimate.totalCents, language)}
        </p>
      </div>

      {estimate.lines.length === 0 ? (
        <div className="mt-4 rounded-lg border border-dashed border-neutral-200 bg-neutral-50 px-4 py-8 text-center text-[12px] text-neutral-500">
          {t("billing.estimateEmpty")}
        </div>
      ) : (
        <div className="mt-4 overflow-x-auto rounded-lg border border-neutral-200 bg-white">
          <table className="w-full min-w-[560px] border-collapse text-[12px]">
            <thead className="bg-neutral-50/60 text-[10px] font-semibold uppercase tracking-wider text-neutral-500">
              <tr>
                <th className="px-3 py-2 text-left">{t("billing.colWebsite")}</th>
                <th className="px-3 py-2 text-right">{t("billing.colRuns")}</th>
                <th className="px-3 py-2 text-right">{t("billing.colSiteFee")}</th>
                <th className="px-3 py-2 text-right">{t("billing.colAiCost")}</th>
                <th className="px-3 py-2 text-right">{t("billing.colAiFee")}</th>
                <th className="px-3 py-2 text-right">{t("billing.colTotal")}</th>
              </tr>
            </thead>
            <tbody>
              {estimate.lines.map((line) => (
                <tr key={line.projectId} className="border-t border-neutral-100">
                  <td className="px-3 py-2 font-medium text-neutral-900">{line.projectName}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-neutral-800">
                    {line.runs}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-neutral-800">
                    {formatEurCents(line.siteFeeCents, language)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-neutral-500">
                    {formatUsd(line.aiCostUsd, language)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-neutral-800">
                    {formatEurCents(line.aiFeeCents, language)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums font-medium text-neutral-900">
                    {formatEurCents(line.siteFeeCents + line.aiFeeCents, language)}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-neutral-200 bg-neutral-50/60 font-semibold text-neutral-900">
                <td className="px-3 py-2" colSpan={2}>
                  {t("billing.totalRow")}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {formatEurCents(estimate.siteFeeCents, language)}
                </td>
                <td className="px-3 py-2 text-right tabular-nums font-normal text-neutral-500">
                  {formatUsd(estimate.aiCostUsd, language)}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {formatEurCents(estimate.aiFeeCents, language)}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {formatEurCents(estimate.totalCents, language)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      <p className="mt-3 text-[11px] leading-snug text-neutral-500">
        {estimate.usdToEurRate === null
          ? t("billing.estimateNoRate")
          : t("billing.estimateNote", {
              rate: formatExchangeRate(estimate.usdToEurRate, language),
            })}
      </p>
    </section>
  );
}
