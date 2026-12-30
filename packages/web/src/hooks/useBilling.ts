import { useQuery } from "@tanstack/react-query";
import { apiJson } from "@/lib/api";
import { BILLING_QUERY_KEY, type BillingResponse } from "@/lib/billing";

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
