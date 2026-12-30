import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Button } from "@/components/atoms/Button";
import { Input } from "@/components/atoms/Input";
import { useT } from "@/i18n/i18n";
import { apiJson } from "@/lib/api";
import {
  type BalanceWarnings,
  BILLING_QUERY_KEY,
  type BillingResponse,
  centsToEurInput,
  formatEurCentsList,
  parseEurToCents,
} from "@/lib/billing";
import { cn } from "@/lib/cn";

/** Limits of `PUT /api/billing/balance-warnings`. */
const MAX_DAY_VALUES = 3;
const MAX_DAYS = 60;
const MAX_MIN_CENTS = 100_000;

/** "3, 1" as [3, 1]. Null unless it is 1 to 3 whole numbers from 1 to 60. */
function parseDays(raw: string): number[] | null {
  const parts = raw
    .split(/[,;\s]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 1 || parts.length > MAX_DAY_VALUES) return null;
  const days: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const value = Number(part);
    if (value < 1 || value > MAX_DAYS) return null;
    days.push(value);
  }
  return days;
}

function sameWarnings(
  days: number[],
  minCents: number,
  other: { days: number[]; minCents: number },
) {
  return minCents === other.minCents && days.join(",") === other.days.join(",");
}

/**
 * When the admin gets a low-balance mail: at how many remaining days of
 * usage, and at which fixed minimum. The server turns both into the balance
 * levels in effect and returns them.
 */
export function BalanceWarningsForm({ warnings }: { warnings: BalanceWarnings }) {
  const { t, language } = useT();
  const queryClient = useQueryClient();
  const [daysInput, setDaysInput] = useState(warnings.days.join(", "));
  const [minInput, setMinInput] = useState(centsToEurInput(warnings.minCents));
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const days = parseDays(daysInput);
  const minCents = parseEurToCents(minInput);
  const daysValid = days !== null;
  const minValid = minCents !== null && minCents >= 0 && minCents <= MAX_MIN_CENTS;
  const isDefault = sameWarnings(warnings.days, warnings.minCents, warnings.defaults);

  async function put(next: { days: number[]; minCents: number }) {
    setSaving(true);
    setSaved(false);
    setSaveError(null);
    try {
      const result = await apiJson<{ warnings: BalanceWarnings }>("/api/billing/balance-warnings", {
        method: "PUT",
        body: JSON.stringify(next),
      });
      queryClient.setQueryData<BillingResponse>(BILLING_QUERY_KEY, (current) =>
        current?.balance
          ? { ...current, balance: { ...current.balance, warnings: result.warnings } }
          : current,
      );
      setDaysInput(result.warnings.days.join(", "));
      setMinInput(centsToEurInput(result.warnings.minCents));
      setSaved(true);
    } catch (e) {
      setSaveError(e instanceof Error && e.message ? e.message : t("billing.warningsSaveFailed"));
    } finally {
      setSaving(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (days === null || minCents === null || !minValid) return;
    void put({ days, minCents });
  }

  return (
    <section className="rounded-2xl border border-neutral-200 bg-white p-6 shadow-sm">
      <h2 className="text-[15px] font-semibold text-neutral-900">{t("billing.warningsTitle")}</h2>
      <p className="mt-1 text-sm leading-relaxed text-neutral-600">{t("billing.warningsBody")}</p>

      <form onSubmit={submit} noValidate className="mt-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <WarningField
            id="billing-warning-days"
            label={t("billing.warningsDaysLabel")}
            value={daysInput}
            onChange={(value) => {
              setDaysInput(value);
              setSaved(false);
            }}
            inputMode="numeric"
            disabled={saving}
            help={t("billing.warningsDaysHelp")}
            error={daysValid ? null : t("billing.warningsDaysInvalid")}
          />
          <WarningField
            id="billing-warning-min"
            label={t("billing.warningsMinLabel")}
            value={minInput}
            onChange={(value) => {
              setMinInput(value);
              setSaved(false);
            }}
            inputMode="decimal"
            disabled={saving}
            help={t("billing.warningsMinHelp")}
            error={minValid ? null : t("billing.warningsMinInvalid")}
          />
        </div>

        <p className="mt-4 rounded-lg border border-neutral-200 bg-neutral-50/60 px-4 py-3 text-[13px] leading-snug text-neutral-700">
          {warnings.thresholdsCents.length === 0
            ? t("billing.warningsLevelsNone")
            : t("billing.warningsLevels", {
                levels: formatEurCentsList(warnings.thresholdsCents, language),
              })}
        </p>

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={saving || !daysValid || !minValid}>
            {saving ? t("common.saving") : t("common.save")}
          </Button>
          <Button
            variant="outline"
            disabled={saving || isDefault}
            onClick={() => void put(warnings.defaults)}
          >
            {t("billing.warningsReset")}
          </Button>
          {saved && (
            <output className="text-sm text-neutral-500">{t("billing.warningsSaved")}</output>
          )}
        </div>
        {saveError && (
          <p role="alert" className="mt-3 text-[13px] text-red-600">
            {saveError}
          </p>
        )}
      </form>
    </section>
  );
}

function WarningField({
  id,
  label,
  value,
  onChange,
  inputMode,
  disabled,
  help,
  error,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  inputMode: "numeric" | "decimal";
  disabled: boolean;
  help: string;
  error: string | null;
}) {
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-[12px] font-medium text-neutral-700">
        {label}
      </label>
      <Input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        inputMode={inputMode}
        autoComplete="off"
        disabled={disabled}
        aria-invalid={error !== null}
        aria-describedby={`${id}-help`}
      />
      <p
        id={`${id}-help`}
        className={cn("mt-1 text-[11px] leading-snug", error ? "text-red-600" : "text-neutral-500")}
      >
        {error ?? help}
      </p>
    </div>
  );
}
