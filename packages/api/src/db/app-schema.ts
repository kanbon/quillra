import { relations } from "drizzle-orm";
import {
  bigint,
  doublePrecision,
  index,
  integer,
  pgTable,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { user } from "./auth-schema.js";
import { timestampMs } from "./columns.js";

export const projectRoleValues = ["admin", "editor", "client"] as const;
export type ProjectRole = (typeof projectRoleValues)[number];

/**
 * Project groups. Optional grouping that lets one operator host multiple
 * agencies on the same Quillra instance, each with its own brand: logo,
 * accent color, and display name. Projects inside a group inherit the
 * group's brand by default; per-project overrides take precedence.
 *
 * The group has its own slug so the customer-facing portal URL doesn't
 * leak the operator's instance domain when the operator wires up a
 * subdomain or proxy in front. Slugs are lowercase letters, digits, and
 * hyphens; uniqueness enforced at the DB level.
 */
export const projectGroups = pgTable("project_groups", {
  id: text("id").primaryKey(),
  /** Display name shown to clients (e.g. "Acme Studio"). */
  name: text("name").notNull(),
  /** URL-safe slug used in the portal route. Globally unique. */
  slug: text("slug").notNull().unique(),
  /** Brand assets cascade: project's value > group's value > instance default > Quillra. */
  brandLogoUrl: text("brand_logo_url"),
  brandAccentColor: text("brand_accent_color"),
  brandDisplayName: text("brand_display_name"),
  /** Optional one-line tagline shown under the brand on the portal page. */
  brandTagline: text("brand_tagline"),
  createdAt: timestampMs("created_at").defaultNow().notNull(),
  updatedAt: timestampMs("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const projects = pgTable("projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  githubRepoFullName: text("github_repo_full_name").notNull(),
  githubInstallationId: text("github_installation_id"),
  /**
   * GitHub's immutable repository id. A mutable `owner/repo` string is not an
   * authorization boundary: repositories can be renamed or transferred. All
   * installation tokens are therefore minted for this exact id.
   */
  githubRepositoryId: text("github_repository_id"),
  /**
   * Monotonic epoch for the repository/branch binding. Every rebind increments
   * it so in-flight requests can reject stale work even after an A -> B -> A
   * sequence restores the same visible values.
   */
  githubBindingGeneration: integer("github_binding_generation").notNull().default(1),
  defaultBranch: text("default_branch").notNull().default("main"),
  /** Shell command for dev preview; use `{port}` or `$PORT`. Empty = auto-detect from package.json */
  previewDevCommand: text("preview_dev_command"),
  /**
   * Repo-relative folder of the site inside a workspace repository, for
   * example "artifacts/site". NULL lets Quillra detect it on every start.
   */
  appDir: text("app_dir"),
  /**
   * "agent" when the preview command or site folder was written by the
   * automatic setup after a failed start, so the settings screen can say so.
   * NULL for values an admin entered and for pure detection.
   */
  previewConfigSource: text("preview_config_source").$type<"agent">(),
  /**
   * The repository state (binding generation and commit) for which the
   * automatic setup already ran. It runs at most once per state.
   */
  previewAutoconfigKey: text("preview_autoconfig_key"),
  /** Monthly AI budget of this website in euro cents, set by its admin; null is unlimited. */
  aiBudgetCents: integer("ai_budget_cents"),
  /** The month ("YYYY-MM") for which the admin was already told the budget is used up. */
  aiBudgetNotifiedPeriod: text("ai_budget_notified_period"),
  /** Optional URL of a logo shown on the branded client login page */
  logoUrl: text("logo_url"),
  /**
   * Per-project brand overrides. When set they win over the group brand
   * and the instance brand. NULL means inherit from the group (or fall
   * through to the instance / Quillra default).
   */
  brandDisplayName: text("brand_display_name"),
  brandAccentColor: text("brand_accent_color"),
  /** Optional FK to a project group. Set NULL to keep the project ungrouped. */
  groupId: text("group_id").references(() => projectGroups.id, {
    onDelete: "set null",
  }),
  /**
   * Set to "astro" while the migration agent is actively rewriting
   * the project to Astro. Server clears this to NULL when the agent
   * emits `done`. While it's set, the Editor locks the composer and
   * hides the preview column; the server also gives the creating admin's
   * migration agent unrestricted project-workspace permissions.
   */
  migrationTarget: text("migration_target"),
  /**
   * The admin who pays for this site when billing is enabled: the member who
   * created the project. NULL for projects created by the instance owner,
   * which are never billed.
   */
  billingUserId: text("billing_user_id").references(() => user.id, { onDelete: "set null" }),
  createdAt: timestampMs("created_at").defaultNow().notNull(),
  updatedAt: timestampMs("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

/**
 * Durable E2B allocation for one member's draft of a project. The workspace
 * id is the primary key so a Quillra instance can never persist two sandboxes
 * for the same draft.
 * Binding generations prevent an old repository sandbox from surviving a
 * repository rebind.
 */
export const projectSandboxes = pgTable(
  "project_sandboxes",
  {
    /** `<projectId>.<userId>` for a member's draft; see services/member-workspace.ts. */
    workspaceId: text("workspace_id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    sandboxId: text("sandbox_id").notNull().unique(),
    githubBindingGeneration: integer("github_binding_generation").notNull(),
    templateId: text("template_id").notNull(),
    previewPid: integer("preview_pid"),
    previewPort: integer("preview_port"),
    createdAt: timestampMs("created_at").defaultNow().notNull(),
    updatedAt: timestampMs("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index("project_sandboxes_project_idx").on(table.projectId)],
);

/**
 * One-time, user-bound GitHub App OAuth handshakes. Only a hash of the state
 * value is persisted; the PKCE verifier is encrypted at rest.
 */
export const githubOauthStates = pgTable(
  "github_oauth_states",
  {
    stateHash: text("state_hash").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    codeVerifier: text("code_verifier").notNull(),
    returnTo: text("return_to").notNull().default("/"),
    expiresAt: timestampMs("expires_at").notNull(),
    createdAt: timestampMs("created_at").defaultNow().notNull(),
  },
  (table) => [index("github_oauth_states_user_idx").on(table.userId)],
);

/**
 * Per-Quillra-user GitHub App authorization. User tokens are used only for
 * repository discovery and access verification. Clone/push always uses a
 * separately minted, repository-scoped installation token.
 */
export const githubUserConnections = pgTable("github_user_connections", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  githubUserId: text("github_user_id").notNull(),
  githubLogin: text("github_login").notNull(),
  accessToken: text("access_token").notNull(),
  refreshToken: text("refresh_token"),
  accessTokenExpiresAt: timestampMs("access_token_expires_at"),
  refreshTokenExpiresAt: timestampMs("refresh_token_expires_at"),
  createdAt: timestampMs("created_at").defaultNow().notNull(),
  updatedAt: timestampMs("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

/** Custom session for client-role users authenticated via email code (no GitHub) */
export const clientSessions = pgTable(
  "client_sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    projectId: text("project_id").notNull(),
    token: text("token").notNull().unique(),
    expiresAt: timestampMs("expires_at").notNull(),
    createdAt: timestampMs("created_at").defaultNow().notNull(),
  },
  (table) => [index("client_sessions_token_idx").on(table.token)],
);

/** One-time email codes used by the branded client login flow */
export const clientLoginCodes = pgTable(
  "client_login_codes",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    email: text("email").notNull(),
    codeHash: text("code_hash").notNull(),
    expiresAt: timestampMs("expires_at").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    createdAt: timestampMs("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("client_login_codes_project_email_unique").on(table.projectId, table.email),
  ],
);

/**
 * Team sessions, email-code login for admins and editors who
 * don't want (or don't have) a GitHub account. Unlike clientSessions these
 * are NOT project-scoped: a team member can access every project they're
 * a member of via projectMembers, identical to a Better Auth session.
 */
export const teamSessions = pgTable(
  "team_sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    token: text("token").notNull().unique(),
    expiresAt: timestampMs("expires_at").notNull(),
    createdAt: timestampMs("created_at").defaultNow().notNull(),
  },
  (table) => [index("team_sessions_token_idx").on(table.token)],
);

/** One-time email codes used by the team email-code login flow */
export const teamLoginCodes = pgTable(
  "team_login_codes",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    codeHash: text("code_hash").notNull(),
    expiresAt: timestampMs("expires_at").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    createdAt: timestampMs("created_at").defaultNow().notNull(),
  },
  (table) => [uniqueIndex("team_login_codes_email_unique").on(table.email)],
);

export const projectMembers = pgTable(
  "project_members",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").notNull().$type<ProjectRole>(),
    invitedByUserId: text("invited_by_user_id"),
    createdAt: timestampMs("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("project_members_project_idx").on(table.projectId),
    index("project_members_user_idx").on(table.userId),
  ],
);

export const projectInvites = pgTable("project_invites", {
  id: text("id").primaryKey(),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  name: text("name"),
  role: text("role").notNull().$type<ProjectRole>(),
  tokenHash: text("token_hash").notNull(),
  invitedByUserId: text("invited_by_user_id").notNull(),
  expiresAt: timestampMs("expires_at").notNull(),
  acceptedAt: timestampMs("accepted_at"),
});

export const instanceInvites = pgTable("instance_invites", {
  id: text("id").primaryKey(),
  email: text("email").notNull(),
  tokenHash: text("token_hash").notNull(),
  invitedByUserId: text("invited_by_user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  expiresAt: timestampMs("expires_at").notNull(),
  acceptedAt: timestampMs("accepted_at"),
});

export const conversations = pgTable(
  "conversations",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /**
     * The user who started the conversation. Drives visibility rules:
     * clients see only their own conversations, admins/editors see every
     * member's conversations (with a user filter in the UI).
     */
    createdByUserId: text("created_by_user_id"),
    title: text("title"),
    agentSessionId: text("agent_session_id"),
    createdAt: timestampMs("created_at").defaultNow().notNull(),
    updatedAt: timestampMs("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index("conversations_project_idx").on(table.projectId)],
);

/**
 * One row per Claude Agent SDK run, an agent "turn" triggered by a
 * single user message. Used by the owner-only Usage tab to break down
 * cost/tokens by project, user, and model. The model_usage_json column
 * stores the SDK's per-model detail as a JSON blob so we don't need a
 * separate table for the (model, run) cross-product.
 */
export const agentRuns = pgTable(
  "agent_runs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    conversationId: text("conversation_id"),
    /** Null when the run was attributed to "Quillra itself" (system
     *  triggers, future background tasks). Normally the signed-in user. */
    userId: text("user_id"),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheCreationTokens: integer("cache_creation_tokens").notNull().default(0),
    costUsd: text("cost_usd").notNull().default("0"),
    numTurns: integer("num_turns").notNull().default(1),
    /**
     * Who pays for this run, copied from the project when the run happened.
     * The copy keeps a month's bill stable when a project is deleted or its
     * billing admin changes later.
     */
    billingUserId: text("billing_user_id"),
    /** JSON: { [modelName]: { inputTokens, outputTokens, cacheReadInputTokens,
     *  cacheCreationInputTokens, costUSD, ... } }, what the SDK's
     *  modelUsage map gave us verbatim. Read with json_each() for
     *  per-model aggregation without a second table. */
    modelUsageJson: text("model_usage_json"),
    createdAt: timestampMs("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("agent_runs_project_idx").on(table.projectId),
    index("agent_runs_user_idx").on(table.userId),
    index("agent_runs_created_idx").on(table.createdAt),
    index("agent_runs_billing_idx").on(table.billingUserId, table.createdAt),
  ],
);

/**
 * Warn/hard usage caps scoped at three levels. `scope` decides how to
 * interpret `target`: "" for global, a project role name for "role",
 * or a user id for "user". The enforcement path walks user → role →
 * global → built-in default when looking up the effective limit for
 * a given (user, role-in-this-project) pair.
 *
 * NULL on either column means "inherit", a row can exist just to set
 * `warn_usd` and leave `hard_usd` to fall back to a less specific scope.
 */
export const usageLimits = pgTable(
  "usage_limits",
  {
    scope: text("scope").notNull().$type<"global" | "role" | "user">(),
    target: text("target").notNull().default(""),
    warnUsd: doublePrecision("warn_usd"),
    hardUsd: doublePrecision("hard_usd"),
    updatedAt: timestampMs("updated_at").defaultNow().notNull(),
  },
  (table) => [uniqueIndex("usage_limits_scope_target_unique").on(table.scope, table.target)],
);

/**
 * Deduplication bookkeeping so a single threshold crossing never emails
 * the operator more than once per calendar month. The (scope, target,
 * month_ymd, kind) tuple is unique: one row per "client user Alice
 * crossed the warn threshold in 2026-03".
 */
export const usageAlertsSent = pgTable(
  "usage_alerts_sent",
  {
    scope: text("scope").notNull(),
    target: text("target").notNull().default(""),
    monthYmd: text("month_ymd").notNull(),
    kind: text("kind").notNull().$type<"warn" | "hard">(),
    sentAt: timestampMs("sent_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("usage_alerts_sent_scope_target_month_kind_unique").on(
      table.scope,
      table.target,
      table.monthYmd,
      table.kind,
    ),
  ],
);

/**
 * Monthly-report delivery log. One row per (user, month_ymd) the
 * scheduler has successfully emailed. Prevents duplicates across the
 * daily tick and boot-time catch-up.
 */
export const usageReportsSent = pgTable(
  "usage_reports_sent",
  {
    userId: text("user_id").notNull(),
    monthYmd: text("month_ymd").notNull(),
    sentAt: timestampMs("sent_at").defaultNow().notNull(),
  },
  (table) => [uniqueIndex("usage_reports_sent_user_month_unique").on(table.userId, table.monthYmd)],
);

/**
 * Operator-editable system-prompt fragment per project role.
 *
 * The hard-coded tool allow-list in services/agent-permissions.ts is still
 * what bounds what an agent can actually do. This table stores plain-English
 * behavior guidance (tone, scope, what to confirm, etc.) that gets appended
 * to the agent's system prompt when a user with that role starts a chat.
 *
 * Seeded with defaults from services/role-prompts.ts on first boot. Owners
 * edit the rows from Instance Settings. Missing rows fall back to the
 * built-in default.
 */
export const rolePermissionPrompts = pgTable("role_permission_prompts", {
  role: text("role").primaryKey(),
  prompt: text("prompt").notNull(),
  updatedAt: timestampMs("updated_at").defaultNow().notNull(),
});

/**
 * Stripe customer of an admin who pays for sites. One row per user; created
 * the first time they open billing.
 */
export const billingCustomers = pgTable("billing_customers", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  stripeCustomerId: text("stripe_customer_id").notNull().unique(),
  /** Set once Stripe confirms a saved payment method for automatic charges. */
  defaultPaymentMethodId: text("default_payment_method_id"),
  createdAt: timestampMs("created_at").defaultNow().notNull(),
  updatedAt: timestampMs("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const billingInvoiceStatusValues = [
  "pending",
  "open",
  "paid",
  "payment_failed",
  "void",
  "error",
] as const;
export type BillingInvoiceStatus = (typeof billingInvoiceStatusValues)[number];

/**
 * One invoice per billing admin and calendar month. The unique key makes the
 * monthly run idempotent: a period is claimed by inserting its row before
 * anything is sent to Stripe.
 */
export const billingInvoices = pgTable(
  "billing_invoices",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    /** Calendar month in UTC, "YYYY-MM". */
    period: text("period").notNull(),
    status: text("status").notNull().$type<BillingInvoiceStatus>(),
    stripeInvoiceId: text("stripe_invoice_id").unique(),
    hostedInvoiceUrl: text("hosted_invoice_url"),
    activeSites: integer("active_sites").notNull(),
    siteFeeCents: integer("site_fee_cents").notNull(),
    aiCostUsd: doublePrecision("ai_cost_usd").notNull(),
    aiMarkupPercent: doublePrecision("ai_markup_percent").notNull(),
    usdToEurRate: doublePrecision("usd_to_eur_rate").notNull(),
    aiFeeCents: integer("ai_fee_cents").notNull(),
    /** Net total in euro cents, before any tax Stripe adds. */
    totalCents: integer("total_cents").notNull(),
    /** JSON array with the per-site breakdown that was invoiced. */
    lines: text("lines").notNull(),
    error: text("error"),
    createdAt: timestampMs("created_at").defaultNow().notNull(),
    updatedAt: timestampMs("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [uniqueIndex("billing_invoices_user_period_unique").on(table.userId, table.period)],
);

export const siteActivationStatusValues = [
  "pending",
  "open",
  "paid",
  "payment_failed",
  "void",
  "error",
] as const;
export type SiteActivationStatus = (typeof siteActivationStatusValues)[number];

/**
 * The first monthly fee of a website, invoiced when the website is created.
 * Its payment is what releases the website's free AI credit. One row per
 * website; the row outlives the website so a fee is never invoiced twice.
 */
export const billingSiteActivations = pgTable("billing_site_activations", {
  projectId: text("project_id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  /** The calendar month (UTC, "YYYY-MM") this fee covers. */
  period: text("period").notNull(),
  status: text("status").notNull().$type<SiteActivationStatus>(),
  feeCents: integer("fee_cents").notNull(),
  projectName: text("project_name").notNull(),
  stripeInvoiceId: text("stripe_invoice_id").unique(),
  hostedInvoiceUrl: text("hosted_invoice_url"),
  error: text("error"),
  createdAt: timestampMs("created_at").defaultNow().notNull(),
  updatedAt: timestampMs("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const billingLedgerKindValues = ["welcome_credit", "top_up", "usage", "adjustment"] as const;
export type BillingLedgerKind = (typeof billingLedgerKindValues)[number];

/**
 * The prepaid AI balance of a billing admin as a ledger: credits are
 * positive, usage is negative, and the balance is the sum. Amounts are
 * millionths of a euro, because one AI run often costs less than a cent.
 * `reference` is unique, so a free credit, a Stripe payment and a run are
 * each booked exactly once however often their trigger repeats.
 */
export const billingLedger = pgTable(
  "billing_ledger",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").notNull().$type<BillingLedgerKind>(),
    amountMicros: bigint("amount_micros", { mode: "number" }).notNull(),
    /** The website a credit or run belongs to; kept after the site is deleted. */
    projectId: text("project_id"),
    /** Who started the run. The balance belongs to `userId`, the site's admin. */
    runUserId: text("run_user_id"),
    costUsd: doublePrecision("cost_usd"),
    usdToEurRate: doublePrecision("usd_to_eur_rate"),
    markupPercent: doublePrecision("markup_percent"),
    reference: text("reference").notNull().unique(),
    note: text("note"),
    createdAt: timestampMs("created_at").defaultNow().notNull(),
  },
  (table) => [index("billing_ledger_user_created_idx").on(table.userId, table.createdAt)],
);

/**
 * Per-admin warning settings and the warning stage that was last mailed, so
 * every level is announced once per descent and again after a top-up.
 */
export const billingBalanceSettings = pgTable("billing_balance_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  /** Comma-separated days of remaining runway that trigger a mail; null uses the defaults. */
  warnDays: text("warn_days"),
  warnMinCents: integer("warn_min_cents"),
  warnStage: integer("warn_stage").notNull().default(0),
  updatedAt: timestampMs("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

/**
 * Key/value store for operator settings that the first-run wizard and the
 * admin screens change at runtime (API keys, GitHub App, mailer backend).
 * Secret values are encrypted by services/crypto.ts before they are written.
 */
export const instanceSettings = pgTable("instance_settings", {
  key: text("key").primaryKey(),
  value: text("value"),
  updatedAt: timestampMs("updated_at").defaultNow().notNull(),
});

export const messages = pgTable(
  "messages",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id").references(() => conversations.id, {
      onDelete: "cascade",
    }),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    role: text("role").notNull(),
    content: text("content").notNull(),
    /** JSON-encoded array of {path, originalName} for image attachments */
    attachments: text("attachments"),
    createdAt: timestampMs("created_at").defaultNow().notNull(),
  },
  (table) => [index("messages_project_idx").on(table.projectId)],
);

/**
 * Durable, display-safe transcript events.
 *
 * `messages` remains the compact user/assistant compatibility history. This
 * ledger preserves the richer transcript the editor renders (thinking blocks,
 * humanized tool activity, questions, checkpoints, and errors) so a reload or
 * another device can reconstruct the same completed conversation.
 *
 * Raw tool inputs, commands, and paths never belong here. The WebSocket handler
 * only writes the already-humanized payloads it is willing to send to a user.
 */
export const chatEvents = pgTable(
  "chat_events",
  {
    /** Monotonic durable cursor used for ordered catch-up. */
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    /** Stable public identifier used to merge/replay without duplicates. */
    eventId: text("event_id").notNull().unique(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    /** One user message and the complete agent response share a turn id. */
    turnId: text("turn_id").notNull(),
    /** Explicit order within a turn; `id` orders events across turns. */
    turnSequence: integer("turn_sequence").notNull(),
    kind: text("kind")
      .notNull()
      .$type<
        | "user"
        | "assistant"
        | "thinking"
        | "tool_call"
        | "tool"
        | "ask"
        | "continue_prompt"
        | "checkpoint"
        | "done"
        | "error"
      >(),
    /** Plain display text when the event has one. */
    content: text("content"),
    /** JSON metadata such as attachments, options, duration, or cost. */
    payload: text("payload"),
    createdAt: timestampMs("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("chat_events_project_idx").on(table.projectId),
    index("chat_events_conversation_cursor_idx").on(table.conversationId, table.id),
    uniqueIndex("chat_events_turn_sequence_unique").on(table.turnId, table.turnSequence),
  ],
);

export const projectsRelations = relations(projects, ({ many }) => ({
  members: many(projectMembers),
  invites: many(projectInvites),
  conversations: many(conversations),
  messages: many(messages),
  chatEvents: many(chatEvents),
}));

export const conversationsRelations = relations(conversations, ({ one, many }) => ({
  project: one(projects, {
    fields: [conversations.projectId],
    references: [projects.id],
  }),
  messages: many(messages),
  chatEvents: many(chatEvents),
}));

export const projectMembersRelations = relations(projectMembers, ({ one }) => ({
  project: one(projects, {
    fields: [projectMembers.projectId],
    references: [projects.id],
  }),
  user: one(user, {
    fields: [projectMembers.userId],
    references: [user.id],
  }),
}));

export const projectInvitesRelations = relations(projectInvites, ({ one }) => ({
  project: one(projects, {
    fields: [projectInvites.projectId],
    references: [projects.id],
  }),
}));

export const messagesRelations = relations(messages, ({ one }) => ({
  project: one(projects, {
    fields: [messages.projectId],
    references: [projects.id],
  }),
  conversation: one(conversations, {
    fields: [messages.conversationId],
    references: [conversations.id],
  }),
  user: one(user, {
    fields: [messages.userId],
    references: [user.id],
  }),
}));

export const chatEventsRelations = relations(chatEvents, ({ one }) => ({
  project: one(projects, {
    fields: [chatEvents.projectId],
    references: [projects.id],
  }),
  conversation: one(conversations, {
    fields: [chatEvents.conversationId],
    references: [conversations.id],
  }),
}));
