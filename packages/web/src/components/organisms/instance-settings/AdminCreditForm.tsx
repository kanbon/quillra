import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Button } from "@/components/atoms/Button";
import { Input } from "@/components/atoms/Input";
import { useT } from "@/i18n/i18n";
import { apiJson } from "@/lib/api";
import {
  BILLING_ADMIN_QUERY_KEY,
  type BillingAdminRow,
  formatEurCents,
  parseEurToCents,
} from "@/lib/billing";

const LABEL_CLASS = "mb-1 block text-[12px] font-medium text-neutral-700";

/**
 * Lets the owner add credit to a site admin's prepaid balance or take some
 * away (a negative amount), with an optional note the admin sees next to
 * the entry.
 */
export function AdminCreditForm({ admins }: { admins: BillingAdminRow[] }) {
  const { t, language } = useT();
  const queryClient = useQueryClient();
  const [userId, setUserId] = useState("");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const selectedId = admins.some((admin) => admin.userId === userId)
    ? userId
    : (admins[0]?.userId ?? "");
  const selected = admins.find((admin) => admin.userId === selectedId);
  const cents = parseEurToCents(amount);
  const amountValid = cents !== null && cents !== 0;
  const showInvalid = touched && !amountValid;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (!selected || cents === null || cents === 0) return;
    setSaving(true);
    setResult(null);
    setSaveError(null);
    try {
      const trimmedNote = note.trim();
      const { balanceCents } = await apiJson<{ balanceCents: number }>(
        "/api/billing/admin/credit",
        {
          method: "POST",
          body: JSON.stringify({
            userId: selected.userId,
            amountCents: cents,
            ...(trimmedNote ? { note: trimmedNote } : {}),
          }),
        },
      );
      setResult(
        t("billingSettings.creditResult", {
          name: selected.name,
          balance: formatEurCents(balanceCents, language),
        }),
      );
      setAmount("");
      setNote("");
      setTouched(false);
      await queryClient.invalidateQueries({ queryKey: BILLING_ADMIN_QUERY_KEY });
    } catch (e) {
      setSaveError(e instanceof Error && e.message ? e.message : t("billingSettings.creditFailed"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)} noValidate>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div>
          <label htmlFor="billing-credit-admin" className={LABEL_CLASS}>
            {t("billingSettings.creditAdminLabel")}
          </label>
          <select
            id="billing-credit-admin"
            value={selectedId}
            onChange={(e) => {
              setUserId(e.target.value);
              setResult(null);
            }}
            disabled={saving}
            className="w-full rounded-md border border-neutral-300 bg-white px-3 py-2 text-sm text-neutral-900 outline-none focus:border-neutral-900 focus:ring-1 focus:ring-neutral-900"
          >
            {admins.map((admin) => (
              <option key={admin.userId} value={admin.userId}>
                {admin.email !== admin.name ? `${admin.name} · ${admin.email}` : admin.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="billing-credit-amount" className={LABEL_CLASS}>
            {t("billingSettings.creditAmountLabel")}
          </label>
          <Input
            id="billing-credit-amount"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            onBlur={() => setTouched(amount.trim() !== "")}
            placeholder="20"
            inputMode="text"
            autoComplete="off"
            disabled={saving}
            aria-invalid={showInvalid}
            aria-describedby="billing-credit-amount-help"
            className="tabular-nums"
          />
        </div>
      </div>
      <p
        id="billing-credit-amount-help"
        className={
          showInvalid
            ? "mt-1 text-[11px] leading-snug text-red-600"
            : "mt-1 text-[11px] leading-snug text-neutral-500"
        }
      >
        {showInvalid
          ? t("billingSettings.creditAmountInvalid")
          : t("billingSettings.creditAmountHelp")}
      </p>

      <div className="mt-3">
        <label htmlFor="billing-credit-note" className={LABEL_CLASS}>
          {t("billingSettings.creditNoteLabel")}
        </label>
        <Input
          id="billing-credit-note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          maxLength={200}
          autoComplete="off"
          disabled={saving}
        />
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button type="submit" variant="outline" disabled={saving || !selected}>
          {saving ? t("common.saving") : t("billingSettings.creditSubmit")}
        </Button>
        {result && <output className="text-[13px] text-neutral-700">{result}</output>}
      </div>
      {saveError && (
        <p role="alert" className="mt-3 text-[13px] text-red-600">
          {saveError}
        </p>
      )}
    </form>
  );
}
