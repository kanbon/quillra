import { type FormEvent, useState } from "react";
import { Button } from "@/components/atoms/Button";
import { Input } from "@/components/atoms/Input";
import { useT } from "@/i18n/i18n";
import { apiJson } from "@/lib/api";
import {
  type BillingSite,
  centsToEurInput,
  formatEurCents,
  MAX_MONTHLY_BUDGET_CENTS,
  parseEurToCents,
} from "@/lib/billing";
import { cn } from "@/lib/cn";

function budgetInput(cents: number | null): string {
  return cents === null ? "" : centsToEurInput(cents);
}

/**
 * A website's usage in the running month and its monthly AI budget. An
 * empty field means no limit. Once the usage reaches the budget, the AI
 * assistant on the website is paused until the next month or until the
 * budget is raised or removed.
 */
export function SiteBudgetForm({
  site,
  onSaved,
}: {
  site: BillingSite;
  onSaved: (sites: BillingSite[]) => void;
}) {
  const { t, language } = useT();
  const [value, setValue] = useState(budgetInput(site.monthlyBudgetCents));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const inputId = `billing-site-${site.projectId}-budget`;
  const empty = value.trim() === "";
  const cents = empty ? null : parseEurToCents(value);
  const valid = empty || (cents !== null && cents >= 0 && cents <= MAX_MONTHLY_BUDGET_CENTS);
  const changed = valid && cents !== site.monthlyBudgetCents;

  async function put(monthlyBudgetCents: number | null) {
    setSaving(true);
    setSaveError(null);
    try {
      const { sites } = await apiJson<{ sites: BillingSite[] }>(
        `/api/billing/sites/${encodeURIComponent(site.projectId)}/budget`,
        { method: "PUT", body: JSON.stringify({ monthlyBudgetCents }) },
      );
      const saved = sites.find((entry) => entry.projectId === site.projectId);
      setValue(budgetInput(saved ? saved.monthlyBudgetCents : monthlyBudgetCents));
      onSaved(sites);
    } catch (e) {
      setSaveError(e instanceof Error && e.message ? e.message : t("billing.budgetSaveFailed"));
    } finally {
      setSaving(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!changed) return;
    void put(cents);
  }

  return (
    <form onSubmit={submit} noValidate className="mt-3">
      <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
        <div>
          <p className="text-[12px] font-medium text-neutral-700">{t("billing.budgetUsedLabel")}</p>
          <p className="mt-1 py-2 text-sm font-medium tabular-nums text-neutral-900">
            {site.monthlyBudgetCents === null
              ? formatEurCents(site.usedThisMonthCents, language)
              : t("billing.budgetUsedOf", {
                  used: formatEurCents(site.usedThisMonthCents, language),
                  budget: formatEurCents(site.monthlyBudgetCents, language),
                })}
          </p>
        </div>
        <div className="w-40">
          <label htmlFor={inputId} className="mb-1 block text-[12px] font-medium text-neutral-700">
            {t("billing.budgetLabel")}
          </label>
          <Input
            id={inputId}
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              setSaveError(null);
            }}
            placeholder={t("billing.budgetNoLimit")}
            inputMode="decimal"
            autoComplete="off"
            disabled={saving}
            aria-invalid={!valid}
            aria-describedby={`${inputId}-help`}
            className="tabular-nums"
          />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="outline" disabled={saving || !changed}>
            {saving ? t("common.saving") : t("common.save")}
          </Button>
          {site.monthlyBudgetCents !== null && (
            <Button variant="ghost" disabled={saving} onClick={() => void put(null)}>
              {t("billing.budgetRemove")}
            </Button>
          )}
        </div>
      </div>
      <p
        id={`${inputId}-help`}
        className={cn(
          "mt-1.5 text-[11px] leading-snug",
          !valid || site.budgetReached ? "text-red-600" : "text-neutral-500",
        )}
      >
        {!valid
          ? t("billing.budgetInvalid")
          : site.budgetReached
            ? t("billing.budgetReachedHelp")
            : t("billing.budgetHelp")}
      </p>
      {saveError && (
        <p role="alert" className="mt-2 text-[13px] text-red-600">
          {saveError}
        </p>
      )}
    </form>
  );
}
