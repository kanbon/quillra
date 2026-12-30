/**
 * Runtime-mutable instance settings stored in Postgres, with env var fallback
 * and AES-256-GCM encryption at rest for values flagged as secrets.
 *
 * Precedence for reads: DB (decrypted on the fly) → env var → default.
 * Writes go straight to the DB, encrypted if the key is a secret. Operators
 * can seed values through environment variables, then explicitly replace
 * them with browser-managed DB values. Verification trust flags are DB-only.
 *
 * Boot migration: the first start after this module is imported walks
 * every secret row and re-encrypts any legacy plaintext value in place.
 * Idempotent, O(number of secret keys).
 */
import { eq, isNotNull, sql } from "drizzle-orm";
import { instanceSettings } from "../db/app-schema.js";
import { user } from "../db/auth-schema.js";
import { db } from "../db/index.js";
import { decryptSecret, encryptSecret, isEncryptedV1 } from "./crypto.js";

/** Keys the wizard is allowed to set. Anything else is rejected. */
export const SETTABLE_KEYS = [
  "ANTHROPIC_API_KEY",
  // Optional secure code-execution provider. E2B credentials may only be
  // changed through the dedicated live-verification flow.
  "E2B_ENABLED",
  "E2B_API_KEY",
  "E2B_TEMPLATE_ID",
  "E2B_VERIFIED_AT",
  // Memory in MiB to request for each sandbox. Only templates built with a
  // maximum memory accept a value other than their own default.
  "SANDBOX_MEMORY_MB",
  // GitHub OAuth app, only for owner wizard sign-in, never for git
  // operations. `GITHUB_CLIENT_SECRET` is a secret.
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  // GitHub App, the only supported credential for repo push operations.
  // No personal access tokens, no human credentials.
  "GITHUB_APP_ID",
  "GITHUB_APP_SLUG",
  "GITHUB_APP_NAME",
  "GITHUB_APP_CLIENT_ID",
  "GITHUB_APP_CLIENT_SECRET",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_APP_WEBHOOK_SECRET",
  // Exact callback configured on the App for per-user authorization. This is
  // not a secret; it lets upgraded instances fail with actionable migration
  // guidance instead of sending users into a broken OAuth flow.
  "GITHUB_APP_OAUTH_CALLBACK_URL",
  // Email provider
  "EMAIL_PROVIDER",
  "EMAIL_FROM",
  "RESEND_API_KEY",
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_USER",
  "SMTP_PASSWORD",
  "SMTP_SECURE",
  // Instance identity / Impressum, publicly visible (email footer, /impressum)
  "INSTANCE_NAME",
  "INSTANCE_OPERATOR_NAME",
  "INSTANCE_OPERATOR_COMPANY",
  "INSTANCE_OPERATOR_EMAIL",
  "INSTANCE_OPERATOR_ADDRESS",
  "INSTANCE_OPERATOR_WEBSITE",
  // Instance-level brand defaults. Layered under group and project
  // overrides; see services/branding.ts. INSTANCE_POWERED_BY = "off"
  // hides the small Quillra footer on white-labeled surfaces (managed
  // SaaS only; self-hosters keep it on by license).
  "INSTANCE_LOGO_URL",
  "INSTANCE_ACCENT_COLOR",
  "INSTANCE_POWERED_BY",
  // Where usage warnings + cap-hit notifications are emailed. Empty =
  // fall back to the organization owner's email at read time.
  "USAGE_ALERT_EMAIL",
  // Billing of site admins through Stripe; see services/billing.ts. The fee
  // settings are net euro amounts and a percentage on top of the API cost.
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "BILLING_ENABLED",
  "BILLING_SITE_FEE_EUR",
  "BILLING_WELCOME_CREDIT_EUR",
  "BILLING_AI_MARKUP_PERCENT",
  "BILLING_USD_EUR_RATE",
  "BILLING_AUTOMATIC_TAX",
] as const;
export type SettableKey = (typeof SETTABLE_KEYS)[number];

/** Keys considered secret, encrypted at rest, and either masked or omitted
 *  when returned to the admin UI. */
export const SECRET_KEYS = new Set<SettableKey>([
  "ANTHROPIC_API_KEY",
  "E2B_API_KEY",
  "GITHUB_CLIENT_SECRET",
  "GITHUB_APP_CLIENT_SECRET",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_APP_WEBHOOK_SECRET",
  "RESEND_API_KEY",
  "SMTP_PASSWORD",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
]);

/** Internal trust state must only come from a successful browser/API
 * verification persisted in the database. Environment variables may supply the
 * credential itself, but cannot bypass that live check. */
const DATABASE_ONLY_KEYS = new Set<string>(["E2B_ENABLED", "E2B_VERIFIED_AT"]);

/**
 * One-shot re-encryption pass at module init. Finds any row whose key is
 * a secret and whose value isn't already in the v1 envelope, and encrypts
 * it in place. Safe to run on every boot, it's a no-op after the first
 * successful pass.
 */
async function migrateLegacyPlaintextSecrets(): Promise<void> {
  const rows = await db
    .select({ key: instanceSettings.key, value: instanceSettings.value })
    .from(instanceSettings)
    .where(isNotNull(instanceSettings.value));
  for (const row of rows) {
    if (!SECRET_KEYS.has(row.key as SettableKey)) continue;
    if (!row.value || isEncryptedV1(row.value)) continue;
    try {
      const enc = encryptSecret(row.value);
      await db
        .update(instanceSettings)
        .set({ value: enc, updatedAt: new Date() })
        .where(eq(instanceSettings.key, row.key));
    } catch (e) {
      console.warn(`[instance-settings] failed to encrypt ${row.key}:`, e);
    }
  }
}

await migrateLegacyPlaintextSecrets();

/**
 * Read the raw DB value for a key and, if it's a secret, decrypt it.
 * Non-secret values pass through unchanged. Legacy plaintext values for
 * secret keys (should be rare after the boot migration, but can happen
 * if the migration failed) are returned as-is so reads don't hard-fail.
 */
async function readDbValue(key: string): Promise<string | undefined> {
  let dbVal: string | undefined;
  try {
    const [row] = await db
      .select({ value: instanceSettings.value })
      .from(instanceSettings)
      .where(eq(instanceSettings.key, key))
      .limit(1);
    dbVal = row?.value ?? undefined;
  } catch (error) {
    console.error(`[instance-settings] failed to read ${key}:`, error);
    return undefined;
  }
  if (!dbVal) return undefined;
  if (SECRET_KEYS.has(key as SettableKey) && isEncryptedV1(dbVal)) {
    try {
      return decryptSecret(dbVal);
    } catch (e) {
      console.error(`[instance-settings] failed to decrypt ${key}:`, e);
      return undefined;
    }
  }
  return dbVal;
}

/**
 * Get a setting with DB → env → default precedence. Most callers only
 * need to pass the key; we look up the same env var name by convention.
 */
export async function getInstanceSetting(
  key: string,
  envKey?: string,
  fallback?: string,
): Promise<string | undefined> {
  const v = (await readDbValue(key))?.trim();
  if (v) return v;
  if (DATABASE_ONLY_KEYS.has(key)) return fallback;
  const envValue = process.env[envKey ?? key]?.trim();
  if (envValue) return envValue;
  return fallback;
}

export async function setInstanceSetting(key: SettableKey, value: string | null): Promise<void> {
  await setInstanceSettingsAtomically([{ key, value }]);
}

/**
 * Apply related settings as one transaction. Secret encryption is completed
 * before the transaction starts, so an encryption failure cannot leave half
 * of a credential bundle persisted.
 */
export async function setInstanceSettingsAtomically(
  writes: ReadonlyArray<{ key: SettableKey; value: string | null }>,
): Promise<void> {
  const now = new Date();
  const prepared = writes.map(({ key, value }) => ({
    key,
    stored:
      value === null || value === "" ? null : SECRET_KEYS.has(key) ? encryptSecret(value) : value,
  }));
  await db.transaction(async (transaction) => {
    for (const { key, stored } of prepared) {
      if (stored === null) {
        await transaction.delete(instanceSettings).where(eq(instanceSettings.key, key));
      } else {
        await transaction
          .insert(instanceSettings)
          .values({ key, value: stored, updatedAt: now })
          .onConflictDoUpdate({
            target: instanceSettings.key,
            set: { value: stored, updatedAt: now },
          });
      }
    }
  });
}

/**
 * Public operator / Impressum info, set via the wizard, rendered in email
 * footers, the branded client login page, and the /impressum route. Never
 * secret.
 */
export type OrganizationInfo = {
  instanceName: string;
  operatorName: string | null;
  company: string | null;
  email: string | null;
  address: string | null;
  website: string | null;
};

export async function getOrganizationInfo(): Promise<OrganizationInfo> {
  const [instanceName, operatorName, company, email, address, website] = await Promise.all([
    await getInstanceSetting("INSTANCE_NAME"),
    await getInstanceSetting("INSTANCE_OPERATOR_NAME"),
    await getInstanceSetting("INSTANCE_OPERATOR_COMPANY"),
    await getInstanceSetting("INSTANCE_OPERATOR_EMAIL"),
    await getInstanceSetting("INSTANCE_OPERATOR_ADDRESS"),
    await getInstanceSetting("INSTANCE_OPERATOR_WEBSITE"),
  ]);
  return {
    instanceName: instanceName || "Quillra",
    operatorName: operatorName ?? null,
    company: company ?? null,
    email: email ?? null,
    address: address ?? null,
    website: website ?? null,
  };
}

/**
 * Returns a status-shape describing what's configured, what's missing, and
 * which values are set (without leaking secrets). Used by the setup wizard
 * to decide whether to show its welcome screen and by the /admin tabs to
 * render their "set" / "from env" / "from db" badges.
 */
export async function getSetupStatus(): Promise<{
  needsSetup: boolean;
  missing: string[];
  /** True when no owner exists yet, so the protected wizard must create
   *  the first owner through passwordless email verification. */
  needsOwner: boolean;
  values: Record<string, { set: boolean; source: "db" | "env" | "none"; value?: string }>;
}> {
  const out: Record<string, { set: boolean; source: "db" | "env" | "none"; value?: string }> = {};
  for (const key of SETTABLE_KEYS) {
    const dbVal = (await readDbValue(key))?.trim() || undefined;
    const envVal = DATABASE_ONLY_KEYS.has(key) ? undefined : process.env[key]?.trim();
    const source: "db" | "env" | "none" = dbVal ? "db" : envVal ? "env" : "none";
    const set = Boolean(dbVal || envVal);
    const rawValue = dbVal ?? envVal;
    let value: string | undefined;
    if (rawValue !== undefined) {
      if (key === "E2B_API_KEY") {
        // Do not return even a suffix of the E2B credential. The UI only
        // needs the set/source flags to offer keep, replace, and reset.
        value = undefined;
      } else if (SECRET_KEYS.has(key)) {
        // Mask: show only last 4 chars
        value = rawValue.length > 6 ? `${"•".repeat(8)}${rawValue.slice(-4)}` : "••••";
      } else {
        value = rawValue;
      }
    }
    out[key] = { set, source, value };
  }
  // Core runtime values that gate the wizard
  const missing: string[] = [];
  if (!out.ANTHROPIC_API_KEY.set) missing.push("ANTHROPIC_API_KEY");
  const e2bVerifiedAt = out.E2B_VERIFIED_AT.value;
  if (
    !out.E2B_API_KEY.set ||
    out.E2B_ENABLED.value !== "true" ||
    !e2bVerifiedAt ||
    Number.isNaN(Date.parse(e2bVerifiedAt))
  ) {
    missing.push("E2B");
  }
  // GitHub App is mandatory, no PAT fallback.
  if (!out.GITHUB_APP_ID.set || !out.GITHUB_APP_PRIVATE_KEY.set) {
    missing.push("GITHUB_APP");
  }

  // Bootstrap check: is there an actual owner? Stray or pre-seeded member
  // rows must not permanently strand an installation without an operator.
  const [owner] = await db
    .select({ present: sql<number>`1` })
    .from(user)
    .where(eq(user.instanceRole, "owner"))
    .limit(1);
  const needsOwner = !owner;
  if (needsOwner) missing.push("__owner");

  return { needsSetup: missing.length > 0, missing, needsOwner, values: out };
}
