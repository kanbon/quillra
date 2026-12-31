import { Link } from "react-router-dom";
import { useT } from "@/i18n/i18n";
import type { BillingInvoiceStatus } from "@/lib/billing";
import { cn } from "@/lib/cn";

/** Statuses of a new website's first fee that are worth telling the admin about. */
export function firstFeeNeedsNotice(status: BillingInvoiceStatus): boolean {
  return (
    status === "open" || status === "pending" || status === "payment_failed" || status === "error"
  );
}

/**
 * Shown after a website was created: its first monthly fee is being charged
 * (or could not be charged), and the free AI credit follows the payment.
 * The website exists either way, so this only informs.
 */
export function FirstFeeNotice({
  status,
  onDismiss,
  className,
}: {
  status: BillingInvoiceStatus;
  onDismiss: () => void;
  className?: string;
}) {
  const { t } = useT();
  const failed = status === "payment_failed" || status === "error";

  return (
    <output
      className={cn(
        "flex flex-wrap items-start justify-between gap-x-4 gap-y-2 rounded-lg border px-4 py-3 text-[13px] leading-snug",
        failed
          ? "border-amber-200 bg-amber-50 text-amber-900"
          : "border-neutral-200 bg-white text-neutral-700",
        className,
      )}
    >
      <span className="min-w-0 flex-1 basis-64">
        {failed ? t("billing.createdFeeFailed") : t("billing.createdFeeCharging")}{" "}
        <Link to="/billing" className="font-medium underline underline-offset-2">
          {t("billing.setupRequiredLink")}
        </Link>
      </span>
      <button
        type="button"
        onClick={onDismiss}
        className="text-xs font-medium underline underline-offset-2"
      >
        {t("common.close")}
      </button>
    </output>
  );
}
