import { type FormEvent, useState } from "react";
import { Button } from "@/components/atoms/Button";
import { Input } from "@/components/atoms/Input";
import { useT } from "@/i18n/i18n";
import { apiJson } from "@/lib/api";
import {
  type BalanceTopUpLimits,
  centsToEurInput,
  formatEurCents,
  parseEurToCents,
} from "@/lib/billing";
import { cn } from "@/lib/cn";

/**
 * Picks an amount (a preset or a custom one) and sends the browser to
 * Stripe's hosted payment page. The credit itself arrives by webhook after
 * Stripe redirects back to the billing page.
 */
export function BalanceTopUpForm({ limits }: { limits: BalanceTopUpLimits }) {
  const { t, language } = useT();
  const [amount, setAmount] = useState(() =>
    centsToEurInput(limits.presetsCents[0] ?? limits.minCents),
  );
  const [touched, setTouched] = useState(false);
  const [redirecting, setRedirecting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const cents = parseEurToCents(amount);
  const valid = cents !== null && cents >= limits.minCents && cents <= limits.maxCents;
  const range = {
    min: formatEurCents(limits.minCents, language),
    max: formatEurCents(limits.maxCents, language),
  };
  const showInvalid = touched && !valid;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (!valid || cents === null) return;
    setRedirecting(true);
    setSubmitError(null);
    try {
      const { url } = await apiJson<{ url: string }>("/api/billing/top-up", {
        method: "POST",
        body: JSON.stringify({ amountCents: cents }),
      });
      window.location.assign(url);
    } catch (e) {
      setSubmitError(e instanceof Error && e.message ? e.message : t("billing.stripeError"));
      setRedirecting(false);
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)} noValidate>
      <h3 className="text-[13px] font-semibold text-neutral-900">{t("billing.topUpTitle")}</h3>

      {limits.presetsCents.length > 0 && (
        <fieldset className="mt-2">
          <legend className="sr-only">{t("billing.topUpPresets")}</legend>
          <div className="flex flex-wrap gap-2">
            {limits.presetsCents.map((preset) => (
              <button
                key={preset}
                type="button"
                aria-pressed={cents === preset}
                disabled={redirecting}
                onClick={() => {
                  setAmount(centsToEurInput(preset));
                  setSubmitError(null);
                }}
                className={cn(
                  "rounded-md border px-3 py-1.5 text-sm font-medium tabular-nums transition-colors disabled:opacity-40",
                  cents === preset
                    ? "border-neutral-900 bg-neutral-900 text-white"
                    : "border-neutral-300 bg-white text-neutral-900 hover:bg-neutral-50",
                )}
              >
                {formatEurCents(preset, language)}
              </button>
            ))}
          </div>
        </fieldset>
      )}

      <div className="mt-3 flex flex-wrap items-end gap-3">
        <div className="w-40">
          <label
            htmlFor="billing-top-up-amount"
            className="mb-1 block text-[12px] font-medium text-neutral-700"
          >
            {t("billing.topUpAmountLabel")}
          </label>
          <Input
            id="billing-top-up-amount"
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
              setSubmitError(null);
            }}
            onBlur={() => setTouched(true)}
            inputMode="decimal"
            autoComplete="off"
            disabled={redirecting}
            aria-invalid={showInvalid}
            aria-describedby="billing-top-up-hint"
            className="tabular-nums"
          />
        </div>
        <Button type="submit" disabled={redirecting}>
          {redirecting
            ? t("billing.redirecting")
            : valid && cents !== null
              ? t("billing.topUpButtonAmount", { amount: formatEurCents(cents, language) })
              : t("billing.topUpButton")}
        </Button>
      </div>
      <p
        id="billing-top-up-hint"
        className={cn(
          "mt-1.5 text-[11px] leading-snug",
          showInvalid ? "text-red-600" : "text-neutral-500",
        )}
      >
        {showInvalid ? t("billing.topUpInvalid", range) : t("billing.topUpRange", range)}
      </p>
      {submitError && (
        <p role="alert" className="mt-2 text-[13px] text-red-600">
          {submitError}
        </p>
      )}
    </form>
  );
}
