import { Fragment } from "react";
import { useT } from "@/i18n/i18n";
import { type BillingUsageResponse, type BillingUsageRole, formatEurCents } from "@/lib/billing";
import { cn } from "@/lib/cn";

const ROLE_KEYS: Record<BillingUsageRole, string> = {
  admin: "billing.roleAdmin",
  editor: "billing.roleEditor",
  client: "billing.roleClient",
};

/** One month of usage: a row per website, the people on it listed below. */
export function BillingUsageTable({
  usage,
  dimmed,
}: {
  usage: BillingUsageResponse;
  /** True while another month loads and this one is still shown. */
  dimmed: boolean;
}) {
  const { t, language } = useT();
  const totalRuns = usage.sites.reduce((sum, site) => sum + site.runs, 0);

  return (
    <div
      aria-busy={dimmed}
      className={cn(
        "mt-4 overflow-x-auto rounded-lg border border-neutral-200 bg-white transition-opacity",
        dimmed && "opacity-60",
      )}
    >
      <table className="w-full min-w-[600px] border-collapse text-[12px]">
        <thead className="bg-neutral-50/60 text-[10px] font-semibold uppercase tracking-wider text-neutral-500">
          <tr>
            <th scope="col" className="px-3 py-2 text-left">
              {t("billing.colWebsitePerson")}
            </th>
            <th scope="col" className="px-3 py-2 text-left">
              {t("billing.colEmail")}
            </th>
            <th scope="col" className="px-3 py-2 text-left">
              {t("billing.colRole")}
            </th>
            <th scope="col" className="px-3 py-2 text-right">
              {t("billing.colRuns")}
            </th>
            <th scope="col" className="px-3 py-2 text-right">
              {t("billing.colCost")}
            </th>
          </tr>
        </thead>
        <tbody>
          {usage.sites.map((site) => (
            <Fragment key={site.projectId}>
              <tr className="border-t border-neutral-200 bg-neutral-50/40">
                <th
                  scope="row"
                  colSpan={3}
                  className="px-3 py-2 text-left font-semibold text-neutral-900"
                >
                  {site.projectName}
                </th>
                <td className="px-3 py-2 text-right tabular-nums font-semibold text-neutral-900">
                  {site.runs}
                </td>
                <td className="px-3 py-2 text-right tabular-nums font-semibold text-neutral-900">
                  {formatEurCents(site.costCents, language)}
                </td>
              </tr>
              {site.members.map((member, index) => (
                <tr
                  key={member.userId ?? `${member.name}-${index}`}
                  className="border-t border-neutral-100"
                >
                  <td className="py-2 pl-6 pr-3 text-neutral-800">{member.name}</td>
                  <td className="px-3 py-2 text-neutral-500">{member.email ?? "-"}</td>
                  <td className="px-3 py-2 text-neutral-500">
                    {member.role && ROLE_KEYS[member.role] ? t(ROLE_KEYS[member.role]) : "-"}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-neutral-800">
                    {member.runs}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-neutral-800">
                    {formatEurCents(member.costCents, language)}
                  </td>
                </tr>
              ))}
            </Fragment>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t border-neutral-200 bg-neutral-50/60 font-semibold text-neutral-900">
            <td className="px-3 py-2" colSpan={3}>
              {t("billing.usageTotalRow")}
            </td>
            <td className="px-3 py-2 text-right tabular-nums">{totalRuns}</td>
            <td className="px-3 py-2 text-right tabular-nums">
              {formatEurCents(usage.totalCents, language)}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
