import { useT } from "@/i18n/i18n";
import { type BalanceEntry, type BalanceEntryKind, formatEurCents } from "@/lib/billing";
import { cn } from "@/lib/cn";

const KIND_KEYS: Record<BalanceEntryKind, string> = {
  welcome_credit: "billing.entryWelcomeCredit",
  top_up: "billing.entryTopUp",
  adjustment: "billing.entryAdjustment",
};

/** Recent credits, top-ups and adjustments on the prepaid balance. */
export function BalanceEntriesList({ entries }: { entries: BalanceEntry[] }) {
  const { t, language } = useT();
  const dateFormat = new Intl.DateTimeFormat(language, { dateStyle: "medium" });

  return (
    <section className="rounded-2xl border border-neutral-200 bg-white p-6 shadow-sm">
      <h2 className="text-[15px] font-semibold text-neutral-900">{t("billing.entriesTitle")}</h2>
      <p className="mt-1 text-[12px] leading-snug text-neutral-500">{t("billing.entriesHelp")}</p>

      {entries.length === 0 ? (
        <div className="mt-4 rounded-lg border border-dashed border-neutral-200 bg-neutral-50 px-4 py-8 text-center text-[12px] text-neutral-500">
          {t("billing.entriesEmpty")}
        </div>
      ) : (
        <ul className="mt-4 divide-y divide-neutral-100 rounded-lg border border-neutral-200 bg-white text-[12px]">
          {entries.map((entry) => {
            const detail = [entry.projectName, entry.note].filter(Boolean).join(" · ");
            return (
              <li key={entry.id} className="flex items-start justify-between gap-4 px-3 py-2">
                <div className="min-w-0">
                  <p className="font-medium text-neutral-900">
                    {KIND_KEYS[entry.kind] ? t(KIND_KEYS[entry.kind]) : entry.kind}
                  </p>
                  <p className="truncate text-[11px] text-neutral-500">
                    <time dateTime={entry.createdAt}>
                      {dateFormat.format(new Date(entry.createdAt))}
                    </time>
                    {detail && ` · ${detail}`}
                  </p>
                </div>
                <p
                  className={cn(
                    "shrink-0 font-medium tabular-nums",
                    entry.amountCents < 0 ? "text-red-700" : "text-green-700",
                  )}
                >
                  {entry.amountCents > 0 && "+"}
                  {formatEurCents(entry.amountCents, language)}
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
