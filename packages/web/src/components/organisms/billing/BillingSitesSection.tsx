import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { BillingSiteRow } from "@/components/organisms/billing/BillingSiteRow";
import { usePollWhile } from "@/hooks/usePollWhile";
import { useT } from "@/i18n/i18n";
import {
  BILLING_QUERY_KEY,
  BILLING_WEBHOOK_POLL_ATTEMPTS,
  BILLING_WEBHOOK_POLL_MS,
  type BillingResponse,
  type BillingSite,
  formatEurCents,
} from "@/lib/billing";

/**
 * The websites an admin pays for. Each row shows whether the first monthly
 * fee was charged (its payment releases the free AI credit) and the
 * website's monthly AI budget.
 */
export function BillingSitesSection({
  sites,
  siteFeeCents,
  welcomeCreditCents,
}: {
  sites: BillingSite[];
  siteFeeCents: number;
  welcomeCreditCents: number;
}) {
  const { t, language } = useT();
  const queryClient = useQueryClient();
  const amounts = {
    fee: formatEurCents(siteFeeCents, language),
    credit: formatEurCents(welcomeCreditCents, language),
  };

  const refetchBilling = useCallback(
    () => queryClient.invalidateQueries({ queryKey: BILLING_QUERY_KEY }),
    [queryClient],
  );

  // The payment of a first fee and its credit arrive by webhook, so after a
  // charge was started keep refetching until the credit shows or the
  // payment ends without one.
  const [chargedProjectId, setChargedProjectId] = useState<string | null>(null);
  const charged = sites.find((site) => site.projectId === chargedProjectId);
  const settled =
    !charged ||
    charged.creditGranted ||
    charged.activation?.status === "payment_failed" ||
    charged.activation?.status === "error" ||
    charged.activation?.status === "void";
  usePollWhile(
    chargedProjectId !== null && !settled,
    refetchBilling,
    BILLING_WEBHOOK_POLL_MS,
    BILLING_WEBHOOK_POLL_ATTEMPTS,
  );

  function replaceSites(update: (current: BillingSite[]) => BillingSite[]) {
    queryClient.setQueryData<BillingResponse>(BILLING_QUERY_KEY, (current) =>
      current?.balance
        ? { ...current, balance: { ...current.balance, sites: update(current.balance.sites) } }
        : current,
    );
    void refetchBilling();
  }

  return (
    <section className="rounded-2xl border border-neutral-200 bg-white p-6 shadow-sm">
      <h2 className="text-[15px] font-semibold text-neutral-900">{t("billing.sitesTitle")}</h2>
      <p className="mt-1 text-sm leading-relaxed text-neutral-600">
        {t("billing.sitesBody", amounts)}
      </p>

      {sites.length === 0 ? (
        <div className="mt-4 rounded-lg border border-dashed border-neutral-200 bg-neutral-50 px-4 py-8 text-center text-[12px] text-neutral-500">
          {t("billing.sitesEmpty")}
        </div>
      ) : (
        <ul className="mt-4 divide-y divide-neutral-100 rounded-lg border border-neutral-200 bg-white">
          {sites.map((site) => (
            <BillingSiteRow
              key={site.projectId}
              site={site}
              amounts={amounts}
              onActivated={(activation) => {
                setChargedProjectId(site.projectId);
                replaceSites((current) =>
                  current.map((entry) =>
                    entry.projectId === site.projectId ? { ...entry, activation } : entry,
                  ),
                );
              }}
              onSitesChanged={(next) => replaceSites(() => next)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
