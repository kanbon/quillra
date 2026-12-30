import { useState } from "react";
import { Button } from "@/components/atoms/Button";
import { Spinner } from "@/components/atoms/Spinner";
import { BillingUsageTable } from "@/components/organisms/billing/BillingUsageTable";
import { useBillingUsage } from "@/hooks/useBilling";
import { useT } from "@/i18n/i18n";
import { formatBillingPeriod } from "@/lib/billing";
import { buildUsageCsv, downloadCsv } from "@/lib/billing-usage-csv";

/**
 * What each website and each person on it used in one month, so an admin
 * can pass the cost on to their clients. The CSV is built in the browser
 * from the same data the table shows.
 */
export function BillingUsageSection() {
  const { t, language } = useT();
  const [period, setPeriod] = useState<string | null>(null);
  const { data, isPending, isError, isPlaceholderData, refetch } = useBillingUsage(period);

  // The select follows the choice at once; the table catches up when the
  // month has loaded.
  const shownPeriod = period ?? data?.period ?? "";
  const periodOptions = data
    ? data.periods.includes(shownPeriod)
      ? data.periods
      : [shownPeriod, ...data.periods]
    : [];

  function download() {
    if (!data) return;
    const csv = buildUsageCsv(data, {
      headers: [
        t("billing.csvMonth"),
        t("billing.csvWebsite"),
        t("billing.csvPerson"),
        t("billing.csvEmail"),
        t("billing.csvRole"),
        t("billing.csvRuns"),
        t("billing.csvCost"),
      ],
      roles: {
        admin: t("billing.roleAdmin"),
        editor: t("billing.roleEditor"),
        client: t("billing.roleClient"),
      },
    });
    downloadCsv(`quillra-usage-${data.period}.csv`, csv);
  }

  return (
    <section className="rounded-2xl border border-neutral-200 bg-white p-6 shadow-sm">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold text-neutral-900">{t("billing.usageTitle")}</h2>
          <p className="mt-1 text-sm leading-relaxed text-neutral-600">{t("billing.usageBody")}</p>
        </div>
        {data && (
          <div className="flex flex-wrap items-end gap-2">
            <div>
              <label
                htmlFor="billing-usage-period"
                className="mb-1 block text-[12px] font-medium text-neutral-700"
              >
                {t("billing.usageMonthLabel")}
              </label>
              <select
                id="billing-usage-period"
                value={shownPeriod}
                onChange={(e) => setPeriod(e.target.value)}
                className="rounded-md border border-neutral-300 bg-white px-3 py-2 text-sm text-neutral-900 outline-none focus:border-neutral-900 focus:ring-1 focus:ring-neutral-900"
              >
                {periodOptions.map((option) => (
                  <option key={option} value={option}>
                    {formatBillingPeriod(option, language)}
                  </option>
                ))}
              </select>
            </div>
            <Button
              variant="outline"
              disabled={data.sites.length === 0 || isPlaceholderData}
              onClick={download}
            >
              {t("billing.usageDownloadCsv")}
            </Button>
          </div>
        )}
      </div>

      {isPending ? (
        <div className="flex items-center justify-center py-10">
          <Spinner className="size-5" />
        </div>
      ) : isError || !data ? (
        <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-red-700">
          <p>{t("billing.usageLoadError")}</p>
          <button
            type="button"
            onClick={() => void refetch()}
            className="mt-2 text-xs font-medium underline underline-offset-2"
          >
            {t("common.retry")}
          </button>
        </div>
      ) : data.sites.length === 0 ? (
        <div className="mt-4 rounded-lg border border-dashed border-neutral-200 bg-neutral-50 px-4 py-8 text-center text-[12px] text-neutral-500">
          {t("billing.usageEmpty", { month: formatBillingPeriod(data.period, language) })}
        </div>
      ) : (
        <BillingUsageTable usage={data} dimmed={isPlaceholderData} />
      )}
    </section>
  );
}
