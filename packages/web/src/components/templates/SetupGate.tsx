/**
 * First-run setup gate. Checks /api/setup/status on mount and, if the
 * instance isn't fully configured, redirects the user to the /setup
 * wizard. The wizard itself is exempt.
 *
 * Keeps a module-level cache of the result so we don't refetch on every
 * navigation, the status only changes after a successful save, and the
 * wizard handles that via its own navigate().
 *
 * A finished setup is also remembered across page loads. A configured
 * instance then renders the app at once and rechecks in the background, so
 * the "checking" screen appears only on a browser's first visit, and there
 * only when the check takes longer than a moment.
 */

import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { SetupStatusScreen } from "@/components/organisms/setup/SetupStatusScreen";
import { apiJson } from "@/lib/api";

type Status = {
  needsSetup: boolean;
  access: "granted" | "token-required" | "owner-required" | "complete";
};

const COMPLETE_KEY = "quillra:setup-complete";
const COMPLETE_STATUS: Status = { needsSetup: false, access: "complete" };
/** How long a first visit waits before it shows the "checking" screen. */
const NOTICE_DELAY_MS = 400;

function rememberedComplete(): boolean {
  try {
    return window.localStorage.getItem(COMPLETE_KEY) === "1";
  } catch {
    return false;
  }
}

function remember(status: Status | null) {
  try {
    if (status && !status.needsSetup) window.localStorage.setItem(COMPLETE_KEY, "1");
    else window.localStorage.removeItem(COMPLETE_KEY);
  } catch {
    // Storage can be unavailable (private mode); the check then runs visibly.
  }
}

let cachedStatus: Status | null = null;

/** Invalidate the module-level cache so the next mount refetches /api/setup/status.
 *  Called by the Setup wizard right before the OAuth hand-off, when the user
 *  returns from GitHub the dashboard will recheck status and see the new owner
 *  without an extra redirect through /setup. */
export function clearSetupGateCache() {
  cachedStatus = null;
  remember(null);
}

export function SetupGate({ children }: { children: ReactNode }) {
  const loc = useLocation();
  // An instance this browser has seen fully set up is shown right away.
  const [optimistic] = useState(() => cachedStatus === null && rememberedComplete());
  const [status, setStatus] = useState<Status | null>(
    cachedStatus ?? (optimistic ? COMPLETE_STATUS : null),
  );
  const [loading, setLoading] = useState(cachedStatus === null && !optimistic);
  const [noticeDue, setNoticeDue] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  const checkStatus = useCallback(async (background = false) => {
    const requestId = ++requestIdRef.current;
    if (!background) {
      setLoading(true);
      setError(null);
      setStatus(null);
    }
    try {
      const nextStatus = await apiJson<Status>("/api/setup/status");
      if (requestId !== requestIdRef.current) return;
      cachedStatus = nextStatus;
      remember(nextStatus);
      setStatus(nextStatus);
    } catch (statusError) {
      if (requestId !== requestIdRef.current) return;
      // A background recheck that fails keeps the app on screen; its own
      // requests report the outage.
      if (background) return;
      // Fail closed: routing into the app without knowing the setup state
      // produces misleading login and empty-dashboard screens.
      cachedStatus = null;
      setError(
        statusError instanceof Error ? statusError.message : "The setup status request failed.",
      );
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!loading) {
      setNoticeDue(false);
      return;
    }
    const timer = window.setTimeout(() => setNoticeDue(true), NOTICE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [loading]);

  useEffect(() => {
    if (cachedStatus !== null) return;
    void checkStatus(optimistic);
    return () => {
      requestIdRef.current += 1;
    };
  }, [checkStatus, optimistic]);

  if (loading) {
    // A blank canvas for the first moment avoids a flash of the notice.
    if (!noticeDue) return <div className="min-h-screen bg-canvas" />;
    return <SetupStatusScreen state="loading" />;
  }

  if (error) {
    return <SetupStatusScreen state="error" detail={error} onRetry={() => void checkStatus()} />;
  }

  const ownerCanReachLogin = status?.access === "owner-required" && loc.pathname === "/login";
  if (status?.needsSetup && loc.pathname !== "/setup" && !ownerCanReachLogin) {
    return <Navigate to="/setup" replace />;
  }
  if (!status?.needsSetup && loc.pathname === "/setup") {
    return <Navigate to="/dashboard" replace />;
  }

  return <>{children}</>;
}
