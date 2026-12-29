import { Heading } from "@/components/atoms/Heading";
import { AppHeader } from "@/components/organisms/AppHeader";
import { BillingOverview } from "@/components/organisms/billing/BillingOverview";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { useT } from "@/i18n/i18n";
import { Navigate } from "react-router-dom";

export function BillingPage() {
  const { t } = useT();
  const me = useCurrentUser();

  // Clients never pay and have no billing; send them back to their project.
  if (me.kind === "client") {
    return <Navigate to={`/p/${me.projectId}`} replace />;
  }

  return (
    <div className="min-h-screen bg-neutral-50">
      <AppHeader />
      <main className="mx-auto max-w-4xl px-4 py-10 sm:px-6">
        <div className="mb-6 flex flex-col gap-1">
          <Heading as="h1" className="text-[28px] font-semibold tracking-tight text-neutral-900">
            {t("billing.pageTitle")}
          </Heading>
          <p className="text-sm text-neutral-500">{t("billing.pageSubtitle")}</p>
        </div>
        <BillingOverview />
      </main>
    </div>
  );
}
