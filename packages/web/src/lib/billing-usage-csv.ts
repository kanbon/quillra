/**
 * The usage report of one month as a CSV file, built in the browser so an
 * admin can bill their clients from it. One row per person per website.
 */
import type { BillingUsageResponse, BillingUsageRole } from "@/lib/billing";

export type UsageCsvLabels = {
  /** Column titles in order: month, website, person, email, role, runs, cost. */
  headers: [string, string, string, string, string, string, string];
  roles: Record<BillingUsageRole, string>;
};

/**
 * Quotes a text cell. A leading apostrophe keeps spreadsheet programs from
 * running a name or note that starts like a formula.
 */
function textCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

/** Cost in euros with a dot as the decimal separator, whatever the UI language. */
function costCell(cents: number): string {
  return (cents / 100).toFixed(2);
}

export function buildUsageCsv(usage: BillingUsageResponse, labels: UsageCsvLabels): string {
  const rows: string[] = [labels.headers.map(textCell).join(",")];
  for (const site of usage.sites) {
    // A website without a per-person breakdown still gets its own row.
    const members =
      site.members.length > 0
        ? site.members
        : [{ name: "", email: null, role: null, runs: site.runs, costCents: site.costCents }];
    for (const member of members) {
      rows.push(
        [
          usage.period,
          textCell(site.projectName),
          textCell(member.name),
          textCell(member.email ?? ""),
          textCell(member.role ? labels.roles[member.role] : ""),
          String(member.runs),
          costCell(member.costCents),
        ].join(","),
      );
    }
  }
  return `${rows.join("\r\n")}\r\n`;
}

/** Hands a CSV to the browser as a download. The BOM makes Excel read UTF-8. */
export function downloadCsv(filename: string, csv: string): void {
  const url = URL.createObjectURL(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
