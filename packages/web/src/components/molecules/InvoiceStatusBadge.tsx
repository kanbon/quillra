import { useT } from "@/i18n/i18n";
import type { BillingInvoiceStatus } from "@/lib/billing";
import { cn } from "@/lib/cn";

const LABEL_KEYS: Record<BillingInvoiceStatus, string> = {
  pending: "billing.statusPending",
  open: "billing.statusOpen",
  paid: "billing.statusPaid",
  payment_failed: "billing.statusPaymentFailed",
  void: "billing.statusVoid",
  error: "billing.statusError",
};

const TONES: Record<BillingInvoiceStatus, string> = {
  pending: "bg-neutral-100 text-neutral-600",
  open: "bg-amber-100 text-amber-700",
  paid: "bg-green-100 text-green-700",
  payment_failed: "bg-red-100 text-red-700",
  void: "bg-neutral-100 text-neutral-500",
  error: "bg-red-100 text-red-700",
};

export function InvoiceStatusBadge({ status }: { status: BillingInvoiceStatus }) {
  const { t } = useT();
  return (
    <span
      className={cn(
        "inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide",
        TONES[status] ?? TONES.pending,
      )}
    >
      {LABEL_KEYS[status] ? t(LABEL_KEYS[status]) : status}
    </span>
  );
}
