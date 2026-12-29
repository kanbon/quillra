import { useT } from "@/i18n/i18n";
import { useEffect, useRef, useState } from "react";

type Props = {
  /** Id for the read-only input, so a label can point at it. */
  id: string;
  value: string;
};

/** A read-only value with a copy button, for URLs the user pastes elsewhere. */
export function CopyField({ id, value }: Props) {
  const { t } = useT();
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      // Clipboard access can be denied; the value stays selectable.
      return;
    }
    setCopied(true);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1400);
  }

  return (
    <div className="flex items-center gap-2">
      <input
        id={id}
        type="text"
        value={value}
        readOnly
        onFocus={(e) => e.currentTarget.select()}
        className="block h-10 min-w-0 flex-1 rounded-md border border-neutral-200 bg-neutral-50 px-3 font-mono text-[12px] text-neutral-700 outline-none focus:border-neutral-900 focus:ring-1 focus:ring-neutral-900"
      />
      <button
        type="button"
        onClick={() => void copy()}
        className="shrink-0 rounded-md border border-neutral-300 bg-white px-3 py-2 text-[13px] font-medium text-neutral-700 shadow-sm hover:bg-neutral-50"
      >
        <span aria-live="polite">{copied ? t("billing.copied") : t("billing.copy")}</span>
      </button>
    </div>
  );
}
