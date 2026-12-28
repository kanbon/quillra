import { InvoiceStatusBadge } from "@/components/molecules/InvoiceStatusBadge";
import { useT } from "@/i18n/i18n";
import { type BillingInvoice, formatBillingPeriod, formatEurCents } from "@/lib/billing";

/** Past invoices, newest month first, each linking to Stripe's hosted page. */
export function BillingInvoicesTable({ invoices }: { invoices: BillingInvoice[] }) {
  const { t, language } = useT();

  return (
    <section className="rounded-2xl border border-neutral-200 bg-white p-6 shadow-sm">
      <h2 className="text-[15px] font-semibold text-neutral-900">{t("billing.invoicesTitle")}</h2>

      {invoices.length === 0 ? (
        <div className="mt-4 rounded-lg border border-dashed border-neutral-200 bg-neutral-50 px-4 py-8 text-center text-[12px] text-neutral-500">
          {t("billing.invoicesEmpty")}
        </div>
      ) : (
        <div className="mt-4 overflow-x-auto rounded-lg border border-neutral-200 bg-white">
          <table className="w-full min-w-[480px] border-collapse text-[12px]">
            <thead className="bg-neutral-50/60 text-[10px] font-semibold uppercase tracking-wider text-neutral-500">
              <tr>
                <th className="px-3 py-2 text-left">{t("billing.colPeriod")}</th>
                <th className="px-3 py-2 text-right">{t("billing.colActiveSites")}</th>
                <th className="px-3 py-2 text-right">{t("billing.colAmount")}</th>
                <th className="px-3 py-2 text-left">{t("billing.colStatus")}</th>
                <th className="px-3 py-2 text-right">{t("billing.colInvoice")}</th>
              </tr>
            </thead>
            <tbody>
              {invoices.map((invoice) => (
                <tr key={invoice.id} className="border-t border-neutral-100">
                  <td className="px-3 py-2 font-medium text-neutral-900">
                    {formatBillingPeriod(invoice.period, language)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-neutral-800">
                    {invoice.activeSites}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums font-medium text-neutral-900">
                    {formatEurCents(invoice.totalCents, language)}
                  </td>
                  <td className="px-3 py-2">
                    <InvoiceStatusBadge status={invoice.status} />
                  </td>
                  <td className="px-3 py-2 text-right">
                    {invoice.hostedInvoiceUrl ? (
                      <a
                        href={invoice.hostedInvoiceUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-medium text-brand hover:underline"
                      >
                        {t("billing.viewInvoice")}
                      </a>
                    ) : (
                      <span className="text-neutral-300">-</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
