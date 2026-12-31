import { useEffect } from "react";

/**
 * Calls `poll` every `intervalMs` while `active` is true, at most
 * `maxAttempts` times. Used after a Stripe payment, whose result reaches
 * the API by webhook a moment after the browser is back.
 */
export function usePollWhile(
  active: boolean,
  poll: () => unknown,
  intervalMs: number,
  maxAttempts: number,
) {
  useEffect(() => {
    if (!active) return;
    let attempts = 0;
    const timer = window.setInterval(() => {
      attempts += 1;
      void poll();
      if (attempts >= maxAttempts) window.clearInterval(timer);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [active, poll, intervalMs, maxAttempts]);
}
