import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import { nanoid } from "nanoid";
import { z } from "zod";
import { instanceInvites, projectGroups, projectMembers, projects } from "../db/app-schema.js";
import { user } from "../db/auth-schema.js";
import { isUniqueViolation } from "../db/errors.js";
import { db } from "../db/index.js";
import type { SessionUser } from "../lib/auth.js";
import { emailEquals, normalizeEmail } from "../lib/email.js";
import { getInstanceBrand } from "../services/branding.js";
import {
  E2bConfigurationError,
  configureE2b,
  getE2bConfigurationStatus,
  invalidE2bConfigurationVerification,
  resetE2b,
} from "../services/e2b-configuration.js";
import { renderInviteEmail } from "../services/email-templates.js";
import {
  clearGithubAppCredentials,
  listInstallations as listGithubAppInstallations,
  resetGithubAppInstallationTokens,
} from "../services/github-app.js";
import {
  disconnectAllGithubUsers,
  disconnectGithubUser,
} from "../services/github-user-connection.js";
import {
  getInstanceSetting,
  getOrganizationInfo,
  setInstanceSetting,
} from "../services/instance-settings.js";
import { isMailerEnabled, sendEmail } from "../services/mailer.js";
import { memberWorkspaceId } from "../services/member-workspace.js";
import { revokePreviewCapability } from "../services/preview-capability.js";
import { beginProjectWriterAuthorizationChange } from "../services/project-workspace-lifecycle.js";
import { reconcileMonthlyReports } from "../services/report-scheduler.js";
import {
  ROLE_NAMES,
  type RoleName,
  listRolePrompts,
  resetRolePrompt,
  setRolePrompt,
} from "../services/role-prompts.js";
import { getOwnerEmail, listUsageLimitRows, upsertUsageLimit } from "../services/usage-limits.js";
import { removeMemberWorkspace } from "../services/workspace.js";

type Variables = {
  user: SessionUser | null;
  clientSession?: { projectId: string } | null;
};

const e2bConfigurationSchema = z
  .object({
    apiKey: z
      .string()
      .trim()
      .min(8)
      .max(512)
      .regex(/^e2b_[A-Za-z0-9_-]+$/)
      .optional(),
    templateId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/)
      .nullable()
      .optional(),
  })
  .strict();

async function requireOwner(c: {
  get: {
    (k: "user"): SessionUser | null;
    (k: "clientSession"): { projectId: string } | null | undefined;
  };
  json: (b: unknown, s: number) => Response;
}) {
  const u = c.get("user");
  if (!u) return { error: c.json({ error: "Unauthorized" }, 401) };
  // A client login is a project-scoped capability, even when its underlying
  // user row belongs to the instance owner. Never let that cookie inherit the
  // user's global role.
  if (c.get("clientSession")) {
    return { error: c.json({ error: "Owner access required" }, 403) };
  }
  const [row] = await db.select().from(user).where(eq(user.id, u.id)).limit(1);
  if (!row || row.instanceRole !== "owner") {
    return { error: c.json({ error: "Owner access required" }, 403) };
  }
  return { user: u };
}

/**
 * A removed member's draft goes with them: revoke access to its preview right
 * away, then remove the sandbox and working copy in the background.
 */
function discardMemberDraft(projectId: string, userId: string): void {
  revokePreviewCapability(memberWorkspaceId(projectId, userId));
  void removeMemberWorkspace(projectId, userId).catch((error) => {
    console.warn(`[workspace] could not remove the draft of ${userId} in ${projectId}:`, error);
  });
}

export const adminRouter = new Hono<{ Variables: Variables }>()
  .get("/members", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;

    // 1) Fetch every user on the instance
    const members = await db
      .select({
        id: user.id,
        name: user.name,
        email: user.email,
        image: user.image,
        instanceRole: user.instanceRole,
        createdAt: user.createdAt,
      })
      .from(user);

    // 2) Fetch every project membership + project name in a single join
    //    so we can group by userId without N+1 queries.
    const memberships = await db
      .select({
        userId: projectMembers.userId,
        projectId: projects.id,
        projectName: projects.name,
        role: projectMembers.role,
      })
      .from(projectMembers)
      .innerJoin(projects, eq(projects.id, projectMembers.projectId));

    // 3) Index by userId
    type ProjectBadge = { id: string; name: string; role: string };
    const byUser = new Map<string, ProjectBadge[]>();
    for (const m of memberships) {
      const arr = byUser.get(m.userId) ?? [];
      arr.push({ id: m.projectId, name: m.projectName, role: m.role });
      byUser.set(m.userId, arr);
    }

    return c.json({
      members: members.map((m) => ({
        ...m,
        projects: (byUser.get(m.id) ?? []).sort((a, b) => a.name.localeCompare(b.name)),
      })),
    });
  })
  .post("/invites", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ email: z.string().trim().email() }).safeParse(body);
    if (!parsed.success) return c.json({ error: "Valid email required" }, 400);

    const email = normalizeEmail(parsed.data.email);
    const token = randomBytes(32).toString("hex");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const expiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
    const matchingInvites = await db
      .select()
      .from(instanceInvites)
      .where(and(emailEquals(instanceInvites.email, email), isNull(instanceInvites.acceptedAt)));
    const existingInvite = matchingInvites[0];

    if (existingInvite) {
      await db
        .update(instanceInvites)
        .set({ email, tokenHash, invitedByUserId: r.user.id, expiresAt })
        .where(eq(instanceInvites.id, existingInvite.id));
      for (const duplicate of matchingInvites.slice(1)) {
        await db.delete(instanceInvites).where(eq(instanceInvites.id, duplicate.id));
      }
    } else {
      await db.insert(instanceInvites).values({
        id: nanoid(),
        email,
        tokenHash,
        invitedByUserId: r.user.id,
        expiresAt,
      });
    }

    // The invited user doesn't need the
    // token to accept, the email-code login flow looks up the email
    // against instanceInvites automatically. Delivery still matters because
    // their later sign-in code uses the same mailer.
    const emailConfigured = await isMailerEnabled();
    let emailed = false;
    if (emailConfigured) {
      try {
        const org = await getOrganizationInfo();
        const base = (process.env.BETTER_AUTH_URL ?? "http://localhost:3000").replace(/\/$/, "");
        const loginUrl = `${base}/login?email=${encodeURIComponent(email)}`;
        const brand = await getInstanceBrand(new URL(c.req.url).host || null);
        const emailBody = await renderInviteEmail({
          brand,
          inviterName: r.user.name ?? r.user.email ?? null,
          role: "admin",
          acceptUrl: loginUrl,
        });
        const result = await sendEmail({
          to: email,
          subject: `You're invited to ${org.instanceName}`,
          html: emailBody.html,
          text: emailBody.text,
        });
        emailed = result.sent;
      } catch {
        /* best-effort */
      }
    }

    return c.json({ ok: true, email, emailConfigured, emailed });
  })
  .get("/invites", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const invites = await db
      .select()
      .from(instanceInvites)
      .where(and(isNull(instanceInvites.acceptedAt), gt(instanceInvites.expiresAt, new Date())));
    return c.json({
      invites: invites.map((i) => ({
        id: i.id,
        email: i.email,
        expiresAt: i.expiresAt.getTime(),
      })),
    });
  })
  .delete("/members/:userId", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const userId = c.req.param("userId");
    if (userId === r.user.id) {
      return c.json({ error: "Cannot remove yourself" }, 400);
    }
    const affectedProjects = await db
      .select({ projectId: projectMembers.projectId })
      .from(projectMembers)
      .where(eq(projectMembers.userId, userId));
    const finishAuthorizationChanges = [
      ...new Set(affectedProjects.map(({ projectId }) => projectId)),
    ].map((projectId) => beginProjectWriterAuthorizationChange(projectId, userId));
    try {
      try {
        await disconnectGithubUser(userId);
      } catch (error) {
        return c.json(
          {
            error:
              error instanceof Error
                ? `GitHub authorization could not be revoked: ${error.message}`
                : "GitHub authorization could not be revoked.",
          },
          502,
        );
      }
      const deleted = await db.delete(user).where(eq(user.id, userId)).returning({ id: user.id });
      if (deleted.length > 0) {
        for (const { projectId } of affectedProjects) discardMemberDraft(projectId, userId);
      }
      return c.newResponse(null, 204);
    } finally {
      for (const finish of finishAuthorizationChanges) finish();
    }
  })
  .delete("/invites/:inviteId", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const inviteId = c.req.param("inviteId");
    await db.delete(instanceInvites).where(eq(instanceInvites.id, inviteId));
    return c.newResponse(null, 204);
  })
  /**
   * Owner-only: send a test email to the SIGNED-IN owner's own email
   * address. The recipient is taken from the session, never from the
   * request body, so this can't be used as an open spam relay.
   * Useful for verifying SMTP / Resend config immediately after saving.
   */
  .post("/test-email", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const email = r.user.email;
    if (!email) {
      return c.json({ ok: false, reason: "No email on account" }, 400);
    }
    const result = await sendEmail({
      to: email,
      subject: "Quillra test email",
      text: "If you received this, your Quillra email configuration is working correctly.",
      html:
        "<p>If you received this, your Quillra email configuration is working correctly.</p>" +
        '<p style="color:#888;font-size:12px;">Sent from the Organization Settings → Email tab.</p>',
    });
    if (result.sent) {
      return c.json({ ok: true, backend: result.backend });
    }
    return c.json({ ok: false, backend: result.backend, reason: result.reason });
  })
  .get("/e2b", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    return c.json(await getE2bConfigurationStatus());
  })
  .put("/e2b", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const body = await c.req.json().catch(() => null);
    const parsed = e2bConfigurationSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: "Enter a valid E2B API key and optional template ID.",
          code: "invalid-configuration",
          verification: invalidE2bConfigurationVerification(),
        },
        400,
      );
    }
    try {
      const configured = await configureE2b(parsed.data);
      return c.json({
        ok: true,
        e2b: configured.status,
        verification: configured.verification,
      });
    } catch (error) {
      if (error instanceof E2bConfigurationError) {
        const status = error.code === "missing-api-key" ? 400 : 502;
        return status === 400
          ? c.json({ error: error.message, code: error.code }, 400)
          : c.json(
              {
                error: error.message,
                code: error.code,
                ...(error.verification ? { verification: error.verification } : {}),
              },
              502,
            );
      }
      return c.json({ error: "E2B configuration could not be verified." }, 502);
    }
  })
  .delete("/e2b", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    try {
      return c.json({ ok: true, e2b: await resetE2b() });
    } catch (error) {
      return c.json(
        {
          error:
            error instanceof E2bConfigurationError
              ? error.message
              : "E2B secure execution could not be reset.",
        },
        502,
      );
    }
  })
  /**
   * Owner-only: list the GitHub App's installations. Renders in the
   * Integrations tab as "which GitHub accounts/orgs have granted the App
   * access to which repos". Returns an empty array if the App isn't
   * configured yet. If the App was deleted on github.com, auto-clears
   * the stored credentials and signals the frontend via `cleared`.
   */
  .get("/github-app/installations", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    try {
      const result = await listGithubAppInstallations();
      return c.json(result);
    } catch (e) {
      return c.json({ installations: [], error: e instanceof Error ? e.message : "Failed" }, 500);
    }
  })
  /**
   * Owner-only: explicitly reset the GitHub App credentials. Used by
   * the "Reset" button in the Integrations tab when the owner deleted
   * the App on github.com and wants to start over, or just wants to
   * switch to a different App.
   */
  .delete("/github-app", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    try {
      await resetGithubAppInstallationTokens(() =>
        disconnectAllGithubUsers(clearGithubAppCredentials),
      );
    } catch (error) {
      return c.json(
        {
          error:
            error instanceof Error
              ? `GitHub credentials could not be revoked: ${error.message}`
              : "GitHub credentials could not be revoked.",
        },
        502,
      );
    }
    return c.json({ ok: true });
  })
  /**
   * Owner-only: cost + token breakdown for the Organization Settings →
   * Usage tab. Aggregates the `agent_runs` table (one row per
   * successful agent invocation) across a configurable date range:
   *
   *   ?range=7d  | 30d | 90d | all   (default 30d)
   *
   * Returns totals + grouped arrays:
   *   - totals: overall cost, tokens, run count
   *   - perProject: one row per project with its slice of the above
   *   - perUser: one row per user (name/email) with their slice
   *   - perModel: one row per distinct model pulled from model_usage_json
   *
   * Uses raw SQL because the per-model aggregation needs jsonb_each to
   * flatten the JSON blob, drizzle doesn't have a clean ergonomic wrapper
   * for that.
   */
  .get("/usage", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;

    const range = (c.req.query("range") ?? "30d").toLowerCase();
    const cutoffMs = (() => {
      if (range === "7d") return Date.now() - 7 * 24 * 60 * 60 * 1000;
      if (range === "90d") return Date.now() - 90 * 24 * 60 * 60 * 1000;
      if (range === "all") return 0;
      return Date.now() - 30 * 24 * 60 * 60 * 1000; // default 30d
    })();

    type Row = Record<string, number | string | null>;
    const cutoff = new Date(cutoffMs);
    try {
      // Sums are cast to double precision so the driver returns JavaScript
      // numbers; Postgres would otherwise send bigint and numeric as strings.
      const totals = (
        await db.execute<Row>(sql`
          SELECT
            count(*)::int AS runs,
            coalesce(sum(cost_usd::double precision), 0)::double precision AS cost_usd,
            coalesce(sum(input_tokens), 0)::double precision AS input_tokens,
            coalesce(sum(output_tokens), 0)::double precision AS output_tokens,
            coalesce(sum(cache_read_tokens), 0)::double precision AS cache_read_tokens,
            coalesce(sum(cache_creation_tokens), 0)::double precision AS cache_creation_tokens
          FROM agent_runs
          WHERE created_at >= ${cutoff}`)
      ).rows[0];

      const perProject = (
        await db.execute<Row>(sql`
          SELECT
            ar.project_id AS project_id,
            coalesce(p.name, '(deleted project)') AS project_name,
            count(*)::int AS runs,
            coalesce(sum(ar.cost_usd::double precision), 0)::double precision AS cost_usd,
            coalesce(sum(ar.input_tokens + ar.output_tokens + ar.cache_read_tokens + ar.cache_creation_tokens), 0)::double precision AS total_tokens
          FROM agent_runs ar
          LEFT JOIN projects p ON p.id = ar.project_id
          WHERE ar.created_at >= ${cutoff}
          GROUP BY ar.project_id, p.name
          ORDER BY cost_usd DESC`)
      ).rows;

      const perUser = (
        await db.execute<Row>(sql`
          SELECT
            ar.user_id AS user_id,
            coalesce(u.name, u.email, '(unknown)') AS display_name,
            coalesce(u.email, '') AS email,
            CASE WHEN u.monthly_usage_reports_enabled THEN 1 ELSE 0 END AS reports_enabled,
            count(*)::int AS runs,
            coalesce(sum(ar.cost_usd::double precision), 0)::double precision AS cost_usd,
            coalesce(sum(ar.input_tokens + ar.output_tokens + ar.cache_read_tokens + ar.cache_creation_tokens), 0)::double precision AS total_tokens
          FROM agent_runs ar
          LEFT JOIN "user" u ON u.id = ar.user_id
          WHERE ar.created_at >= ${cutoff}
          GROUP BY ar.user_id, u.name, u.email, u.monthly_usage_reports_enabled
          ORDER BY cost_usd DESC`)
      ).rows;

      const perModel = (
        await db.execute<Row>(sql`
          SELECT
            je.key AS model,
            count(*)::int AS runs,
            coalesce(sum((je.value->>'costUSD')::double precision), 0)::double precision AS cost_usd,
            coalesce(sum((je.value->>'inputTokens')::double precision), 0)::double precision AS input_tokens,
            coalesce(sum((je.value->>'outputTokens')::double precision), 0)::double precision AS output_tokens,
            coalesce(sum((je.value->>'cacheReadInputTokens')::double precision), 0)::double precision AS cache_read_tokens,
            coalesce(sum((je.value->>'cacheCreationInputTokens')::double precision), 0)::double precision AS cache_creation_tokens
          FROM agent_runs ar
          CROSS JOIN LATERAL jsonb_each(ar.model_usage_json::jsonb) AS je(key, value)
          WHERE ar.created_at >= ${cutoff}
            AND ar.model_usage_json IS NOT NULL
          GROUP BY je.key
          ORDER BY cost_usd DESC`)
      ).rows;

      return c.json({
        range,
        since: cutoffMs,
        totals,
        perProject,
        perUser,
        perModel,
      });
    } catch (e) {
      console.error("[admin] usage query failed:", e);
      return c.json({ error: "Usage query failed" }, 500);
    }
  })

  /**
   * Per-user drill-down for the Usage tab. Returns a 12-month (or
   * custom-length) breakdown + per-project + per-model splits for a
   * single user. All aggregation is client-agnostic: the same SQL shape
   * works whether the caller wants a chart or a CSV export.
   */
  .get("/usage/users/:userId", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const userId = c.req.param("userId");
    const monthsRaw = Number(c.req.query("months") ?? 12);
    const months = Number.isFinite(monthsRaw)
      ? Math.max(1, Math.min(36, Math.floor(monthsRaw)))
      : 12;
    const now = new Date();
    const from = new Date(now.getFullYear(), now.getMonth() - (months - 1), 1).getTime();

    const [u] = await db.select().from(user).where(eq(user.id, userId)).limit(1);
    if (!u) return c.json({ error: "User not found" }, 404);

    type AggRow = Record<string, number | string | null>;

    const fromDate = new Date(from);

    const monthly = (
      await db.execute<AggRow>(sql`
        SELECT
          to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM') AS month,
          count(*)::int AS runs,
          coalesce(sum(cost_usd::double precision), 0)::double precision AS cost_usd,
          coalesce(sum(input_tokens), 0)::double precision AS input_tokens,
          coalesce(sum(output_tokens), 0)::double precision AS output_tokens
        FROM agent_runs
        WHERE user_id = ${userId} AND created_at >= ${fromDate}
        GROUP BY month
        ORDER BY month ASC`)
    ).rows;

    const perProject = (
      await db.execute<AggRow>(sql`
        SELECT
          ar.project_id AS project_id,
          coalesce(p.name, '(deleted project)') AS project_name,
          count(*)::int AS runs,
          coalesce(sum(ar.cost_usd::double precision), 0)::double precision AS cost_usd
        FROM agent_runs ar
        LEFT JOIN projects p ON p.id = ar.project_id
        WHERE ar.user_id = ${userId} AND ar.created_at >= ${fromDate}
        GROUP BY ar.project_id, p.name
        ORDER BY cost_usd DESC`)
    ).rows;

    const perModel = (
      await db.execute<AggRow>(sql`
        SELECT
          je.key AS model,
          coalesce(sum((je.value->>'costUSD')::double precision), 0)::double precision AS cost_usd,
          count(DISTINCT ar.id)::int AS runs,
          coalesce(sum((je.value->>'inputTokens')::double precision), 0)::double precision AS input_tokens,
          coalesce(sum((je.value->>'outputTokens')::double precision), 0)::double precision AS output_tokens
        FROM agent_runs ar
        CROSS JOIN LATERAL jsonb_each(coalesce(ar.model_usage_json, '{}')::jsonb) AS je(key, value)
        WHERE ar.user_id = ${userId} AND ar.created_at >= ${fromDate}
        GROUP BY je.key
        ORDER BY cost_usd DESC`)
    ).rows;

    const totals = (
      await db.execute<AggRow>(sql`
        SELECT
          count(*)::int AS runs,
          coalesce(sum(cost_usd::double precision), 0)::double precision AS cost_usd,
          coalesce(sum(input_tokens), 0)::double precision AS input_tokens,
          coalesce(sum(output_tokens), 0)::double precision AS output_tokens
        FROM agent_runs
        WHERE user_id = ${userId} AND created_at >= ${fromDate}`)
    ).rows[0];

    return c.json({
      user: { id: u.id, displayName: u.name || u.email, email: u.email },
      since: from,
      months,
      monthly,
      perProject,
      perModel,
      totals,
    });
  })

  /**
   * Read the current usage-limit configuration: raw rows from
   * usage_limits plus the effective alert recipient email (falls back
   * to the org owner's address).
   */
  .get("/usage/limits", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const rows = await listUsageLimitRows();
    const alertEmail = (await getInstanceSetting("USAGE_ALERT_EMAIL")) ?? "";
    const fallbackEmail = (await getOwnerEmail()) ?? "";
    return c.json({ rows, alertEmail, fallbackEmail });
  })

  /**
   * Bulk-replace the usage-limit configuration. Accepts a flat list of
   * rows and upserts them one by one, a row with both warn and hard
   * null is treated as a delete. Also updates the alert-email instance
   * setting in the same call so the UI can save everything with a
   * single request.
   */
  .post("/usage/limits", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const body = await c.req.json().catch(() => null);
    const schema = z.object({
      alertEmail: z.string().email().or(z.literal("")).optional(),
      rows: z
        .array(
          z.object({
            scope: z.enum(["global", "role", "user"]),
            target: z.string().default(""),
            warnUsd: z.number().nonnegative().nullable(),
            hardUsd: z.number().nonnegative().nullable(),
          }),
        )
        .default([]),
    });
    const parsed = schema.safeParse(body);
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    for (const row of parsed.data.rows) {
      await upsertUsageLimit(row.scope, row.target, row.warnUsd, row.hardUsd);
    }
    if (parsed.data.alertEmail !== undefined) {
      await setInstanceSetting("USAGE_ALERT_EMAIL", parsed.data.alertEmail);
    }
    return c.json({ ok: true });
  })

  /**
   * Per-user preferences, currently just the "send me a monthly usage
   * report" opt-in, but the endpoint is shaped so additional user-level
   * toggles can land here without another route.
   */
  .patch("/users/:userId/preferences", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const userId = c.req.param("userId");
    const body = await c.req.json().catch(() => null);
    const schema = z.object({
      monthlyUsageReportsEnabled: z.boolean().optional(),
    });
    const parsed = schema.safeParse(body);
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const patch: Record<string, unknown> = {};
    if (parsed.data.monthlyUsageReportsEnabled !== undefined) {
      patch.monthlyUsageReportsEnabled = parsed.data.monthlyUsageReportsEnabled;
    }
    if (Object.keys(patch).length === 0) return c.json({ ok: true });
    await db.update(user).set(patch).where(eq(user.id, userId));
    return c.json({ ok: true });
  })

  /**
   * Manual trigger for the monthly-report reconciler. Same entry point
   * the cron uses; useful for dev testing and a one-click "send it now"
   * button if the operator is debugging their report flow.
   */
  .post("/reports/reconcile", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const result = await reconcileMonthlyReports();
    return c.json(result);
  })

  /**
   * List every role's effective permission prompt. Used by the Instance
   * Settings "Permissions" tab. Returns the built-in default alongside
   * the current value so the UI can render a "Reset to default" control.
   */
  .get("/role-prompts", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const rows = await listRolePrompts();
    return c.json({ roles: rows });
  })

  /**
   * Replace the stored prompt for one role. Empty values are rejected;
   * reset-to-default goes through DELETE instead.
   */
  .put("/role-prompts/:role", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const role = c.req.param("role") as RoleName;
    if (!(ROLE_NAMES as readonly string[]).includes(role)) {
      return c.json({ error: "Unknown role" }, 400);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ prompt: z.string().min(1) }).safeParse(body);
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    try {
      await setRolePrompt(role, parsed.data.prompt);
      return c.json({ ok: true });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : "Save failed" }, 400);
    }
  })

  /**
   * Drop the stored row for one role so the built-in default takes over
   * on the next chat turn. Idempotent: returns the default either way.
   */
  .delete("/role-prompts/:role", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const role = c.req.param("role") as RoleName;
    if (!(ROLE_NAMES as readonly string[]).includes(role)) {
      return c.json({ error: "Unknown role" }, 400);
    }
    const defaultPrompt = await resetRolePrompt(role);
    return c.json({ ok: true, prompt: defaultPrompt });
  })

  /**
   * Project groups (white-label container). The same Quillra instance
   * can host multiple agencies, each with its own brand and project
   * subset. Owner-only because misuse here would let anyone rename or
   * detach a peer agency's projects.
   */
  .get("/groups", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const rows = await db.select().from(projectGroups).orderBy(projectGroups.name);
    // For each group, count how many projects reference it. Cheap with
    // the small project counts we expect on a single instance.
    const projectCountByGroup = new Map<string, number>();
    const all = await db.select({ id: projects.id, groupId: projects.groupId }).from(projects);
    for (const p of all) {
      if (!p.groupId) continue;
      projectCountByGroup.set(p.groupId, (projectCountByGroup.get(p.groupId) ?? 0) + 1);
    }
    return c.json({
      groups: rows.map((g) => ({
        ...g,
        projectCount: projectCountByGroup.get(g.id) ?? 0,
      })),
    });
  })

  .post("/groups", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const body = await c.req.json().catch(() => null);
    const schema = z.object({
      name: z.string().min(1).max(120),
      slug: z
        .string()
        .min(2)
        .max(40)
        .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, "Lowercase letters, digits, and hyphens"),
      brandLogoUrl: z.string().url().optional().nullable(),
      brandAccentColor: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/, "Hex color like #C1121F")
        .optional()
        .nullable(),
      brandDisplayName: z.string().max(120).optional().nullable(),
      brandTagline: z.string().max(200).optional().nullable(),
    });
    const parsed = schema.safeParse(body);
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    try {
      const id = nanoid();
      await db.insert(projectGroups).values({
        id,
        name: parsed.data.name.trim(),
        slug: parsed.data.slug.trim(),
        brandLogoUrl: parsed.data.brandLogoUrl?.trim() || null,
        brandAccentColor: parsed.data.brandAccentColor?.trim() || null,
        brandDisplayName: parsed.data.brandDisplayName?.trim() || null,
        brandTagline: parsed.data.brandTagline?.trim() || null,
      });
      return c.json({ id, ok: true });
    } catch (e) {
      // UNIQUE on slug => surface a friendly error.
      if (isUniqueViolation(e)) {
        return c.json({ error: "A group with that slug already exists." }, 409);
      }
      // Driver errors carry the SQL text and its parameters; log them instead
      // of sending them to the browser.
      console.error("[admin] failed to create project group:", e);
      return c.json({ error: "Create failed" }, 500);
    }
  })

  .put("/groups/:id", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => null);
    const schema = z
      .object({
        name: z.string().min(1).max(120).optional(),
        slug: z
          .string()
          .min(2)
          .max(40)
          .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/)
          .optional(),
        brandLogoUrl: z.string().url().nullable().optional(),
        brandAccentColor: z
          .string()
          .regex(/^#[0-9a-fA-F]{6}$/)
          .nullable()
          .optional(),
        brandDisplayName: z.string().max(120).nullable().optional(),
        brandTagline: z.string().max(200).nullable().optional(),
      })
      .strict();
    const parsed = schema.safeParse(body);
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const patch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed.data)) {
      // Trim strings; pass through nulls so the operator can clear a field.
      if (typeof v === "string") patch[k] = v.trim();
      else patch[k] = v;
    }
    if (Object.keys(patch).length === 0) return c.json({ ok: true });
    try {
      await db.update(projectGroups).set(patch).where(eq(projectGroups.id, id));
      return c.json({ ok: true });
    } catch (e) {
      if (isUniqueViolation(e)) {
        return c.json({ error: "A group with that slug already exists." }, 409);
      }
      console.error("[admin] failed to update project group:", e);
      return c.json({ error: "Save failed" }, 500);
    }
  })

  .delete("/groups/:id", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const id = c.req.param("id");
    // The FK on projects.groupId is ON DELETE SET NULL, so projects
    // detach automatically and inherit instance defaults.
    await db.delete(projectGroups).where(eq(projectGroups.id, id));
    return c.json({ ok: true });
  });
