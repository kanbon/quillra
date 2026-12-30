import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { apiJson } from "@/lib/api";
import {
  BILLING_QUERY_KEY,
  BILLING_USAGE_QUERY_KEY,
  type BillingResponse,
  type BillingUsageResponse,
} from "@/lib/billing";

/**
 * The signed-in team member's billing status. Client sessions get a 403
 * from the API, so callers pass `enabled: false` for them.
 */
export function useBilling(enabled = true) {
  return useQuery({
    queryKey: BILLING_QUERY_KEY,
    queryFn: () => apiJson<BillingResponse>("/api/billing"),
    enabled,
  });
}

/**
 * What the admin's websites used in one month ("YYYY-MM", UTC), per website
 * and per person. Without a period the API answers for the current month.
 * The previous month stays on screen while another one loads.
 */
export function useBillingUsage(period: string | null) {
  return useQuery({
    queryKey: [...BILLING_USAGE_QUERY_KEY, period ?? "current"],
    queryFn: () =>
      apiJson<BillingUsageResponse>(
        period ? `/api/billing/usage?period=${encodeURIComponent(period)}` : "/api/billing/usage",
      ),
    placeholderData: keepPreviousData,
  });
}
