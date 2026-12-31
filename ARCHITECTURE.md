# Architecture

This document is for people who want to read, modify, or extend Quillra.
It describes how the pieces fit together and why they're organised the way
they are. For how to run and contribute, see [CONTRIBUTING.md](CONTRIBUTING.md).

## The mental model

Quillra is a chat-based editor that drives a real Git repository. The user
types what they want in plain language, an agent makes actual commits against
their project, and the existing hosting pipeline deploys them. There is no
headless CMS, no content database, and no separate "published" storage: the
repo is the source of truth.

Four pieces make that work:

1. **A React SPA** in the browser where the user chats, sees a live preview,
   and hits publish.
2. **A Hono control plane** that owns the websocket chat loop, one persistent
   credential-free Git working copy per project, and a Postgres database for
   users, projects, memberships, conversations, and usage.
3. **The Claude Agent SDK** running in-process inside the backend. When a
   message arrives, the backend runs `query(...)` against the workspace clone
   with a scoped tool allow-list. File operations stay in the hardened control
   plane; the SDK has no local Bash fallback.
4. **E2B project sandboxes** where repository-defined shell commands,
   dependency installers, lifecycle scripts, and preview servers run. A custom
   MCP tool routes approved commands to the current project's sandbox. Command
   output is captured remotely with hard byte limits and returned after the
   command exits; untrusted output never streams into an unbounded SDK buffer.
   Quillra bootstraps separate locked OS users for project processes and its
   trusted preview ingress relay.

Everything else is supporting infrastructure: auth, email, billing limits,
the first-run setup wizard, and the GitHub App that lets us push without
personal access tokens.

## Repository layout

```
quillra/
  packages/
    api/                backend (Hono, Drizzle, Claude Agent SDK)
    web/                frontend (React, Vite, TailwindCSS)
  scripts/              one-shot maintenance scripts
  .github/workflows/    CI: checks, signup E2E, and container smoke tests
  docs/railway.md       Railway deployment and Template publishing checklist
  biome.json            formatter + linter config (shared by both packages)
  railway.json          Railway service build, healthcheck, and restart policy
  turbo.json            task runner config
  ARCHITECTURE.md       this file
  CONTRIBUTING.md       how to contribute
  README.md             product pitch and self-host guide
```

## Backend (`packages/api`)

### Entrypoint and composition

`packages/api/src/index.ts` is the Hono app. It wires up middleware (auth
context, CORS, cookies), mounts each route module, and starts the HTTP and
websocket servers. It does not contain business logic: every concrete
operation lives in `routes/` or `services/`.

### Routes (`src/routes/`)

Each file is a Hono sub-router. The chat-facing endpoints are split further
because `projects/` alone would be 1,200 lines otherwise.

```
routes/
  admin.ts              owner-only endpoints (usage reports, user list)
  clients.ts            public-ish endpoints for the branded client login
  github.ts             GitHub App repository discovery and metadata
  instance.ts           public instance metadata (/impressum etc)
  setup.ts              first-run wizard API
  team-login.ts         passwordless 6-digit email code flow
  team.ts               team/member management
  projects/
    index.ts            composes the sub-routers into projectsRouter
    shared.ts           Variables type and auth helpers
    crud.ts             list, create, read, update, delete
    publish.ts          publish flow, changes diff, discard
    preview.ts          E2B preview control and debug
    chat.ts             conversations and message history
    files.ts            file read, uploads, asset delete, logo
    presence.ts         collaborative-presence heartbeat
```

A route handler's job is to parse the request, check permissions, and call
into services. Database reads that are trivial (one row by id) stay in the
handler; anything non-trivial moves to a service.

### Services (`src/services/`)

Services are plain functions that own a single concern. They're the only
place that touches external systems (GitHub, filesystem, Anthropic API,
SMTP), and they're the only place that knows how to orchestrate a multi-step
operation.

```
services/
  agent.ts                      runs a chat turn against the Claude Agent SDK
  agent-prompts.ts              system prompts and per-framework hints
  agent-permissions.ts          tool allow-list by project role
  agent-stream-mapper.ts        translates SDK events into WS frames
  agent-diagnostics-tools.ts    preview diagnostics MCP server
  agent-humanizer.ts            friendly names for tool events in the UI
  astro-migration-skill.ts      the prompt for the Astro migration agent
  workspace.ts                  per-project local clone and hardened git ops
  e2b-adapter.ts                narrow wrapper around the E2B SDK
  e2b-configuration.ts          verified key/template configuration and rotation
  e2b-runtime.ts                one sandbox lifecycle per project
  e2b-workspace-sync.ts         bounded file sync across the execution boundary
  e2b-verification.ts           temporary live-probe sandbox for setup
  framework.ts + registry       detect and describe the project framework
  github-app.ts + rest          GitHub App auth and REST calls
  crypto.ts                     secret storage with AES-GCM
  instance-settings.ts          key/value store for operator settings
  mailer.ts                     SMTP and Resend abstraction
  email-template.ts + -s.ts     branded email rendering
  usage-limits.ts               per-user and per-role spend caps
  usage-alert-emails.ts         threshold crossing notifications
  report-scheduler.ts           monthly usage report cron
  presence.ts                   in-memory who's-editing-what
  preview-status.ts             E2B preview-server health polling
  image.ts                      sharp-based WebP pipeline
```

### Websocket layer (`src/ws/`)

`ws/chat-handler.ts` is the one file that ties the agent run, the project's
workspace, and the spend-limit checks together. Every chat message flows
through it:

1. Authenticate the connection (team, Better Auth, or client session).
2. Check the user is a member of this project.
3. Clone or update the member's private, credential-free draft of the project.
4. Check if the user is already over their spend cap.
5. Synchronize the draft's files into that draft's E2B sandbox.
6. Run the agent with `runProjectAgent(...)`. Local file tools remain
   role-scoped; approved shell tools execute through E2B.
7. Synchronize allowed file changes back to the control-plane working copy and
   stream events to the browser.
8. Persist the assistant's final message, fire threshold alerts if any were
   crossed, clear the migration flag on a clean Astro migration exit, and
   emit a single `done` frame with total cost and duration.

It is the product's main runtime surface. It lives on its own so new chat
features don't become a diff on a 2,000-line entrypoint.

### Database (`src/db/`)

Postgres via Drizzle and node-postgres. The files:

- `index.ts` - connection pool, the Drizzle handle, and the boot-time
  migration run.
- `schema.ts` - re-exports the full schema (app + auth).
- `app-schema.ts` - projects, memberships, conversations, messages, usage,
  instance settings.
- `auth-schema.ts` - Better Auth tables (users, sessions, accounts).
- `locks.ts` - transaction-scoped advisory locks for check-then-write
  sequences such as invite acceptance and the first-owner claim.
- `errors.ts` - helpers for recognising Postgres error codes.

The SQL migrations in `packages/api/drizzle` are generated from the schema
with `pnpm db:generate` and applied automatically at boot under an advisory
lock, so concurrent starts wait for each other. Every database call is
asynchronous. Postgres runs transactions concurrently, so any sequence that
reads and then writes based on what it read needs a transaction plus either a
lock from `locks.ts` or a single atomic statement.

Better Auth owns the user table; Quillra app tables reference `user.id` by
foreign key. There is no separate "owner" table: ownership is represented
by `user.instanceRole = "owner"`.

### Workspace model

Every project member edits in a private draft. A draft is a credential-free
clone on persistent control-plane storage under
`$WORKSPACE_DIR/<projectId>/members/<userId>/repo` (default root:
`packages/api/data/workspaces/`), with its own E2B sandbox and its own live
preview. This working copy is where Quillra's hardened file tools and Git
operations run. Repository-defined executables never run there.

A draft is addressed by a workspace id, `<projectId>.<userId>`
(`services/member-workspace.ts`). The workspace, sandbox and preview layers key
their locks and state by that id and treat it as opaque, so two members can
chat, preview and publish at the same time without seeing each other's
unpublished work. Code that needs the project itself (database rows, GitHub
tokens, membership) converts the id back to the project id. A bare project id
names the whole project: deleting a project or rebinding its repository fans
out to every draft, and removing a member deletes that member's draft.

Publishing commits the member's draft, fetches the project branch, merges in
whatever other members published meanwhile, and pushes. Changes to different
parts of the site merge automatically. Overlapping changes go to the conflict
resolver agent; when it cannot combine them, the merge is rolled back, nothing
is pushed, and the draft stays as it was. Discarding resets only the member's
own draft, so every role may do it.

Instances that ran with one shared working copy per project keep their
unpublished changes: the first member who opens the project takes the shared
copy over as their draft.

When a project needs command execution, installation, or preview, Quillra
creates or reconnects to that project's E2B sandbox and mirrors the permitted
workspace files into it. `.git`, `node_modules`, Quillra temporary state,
symbolic links, special entries, unsafe paths, and snapshots over the configured
limits do not cross the boundary. Command changes are synchronized back through
the same validation. Project sandboxes are not shared. Repository-defined
commands run under the locked project OS user; they do not run as the trusted
relay user.

The preview server runs inside E2B. The user's browser talks to it only through
Quillra's capability-authenticated host gateway. Its opaque per-project hostname
keeps the browser path identical to the sandbox dev-server path, which makes SPA
history, root-relative resources, and HMR WebSockets framework-transparent.
An initial 60-second handoff is consumed once and exchanged for a separate
HttpOnly session bound to the exact host, project, and port. The gateway
connects to the private E2B relay endpoint and injects its traffic access token
server-side. E2B validates that token, then Quillra's trusted in-sandbox relay
strips it before forwarding the request to the project server. Quillra does not
disclose the provider URL, although untrusted preview code can reflect its
upstream hostname. That hostname is not a credential; the traffic token is
never exposed to the browser or project code.
The browser renders the preview origin inside a restricted iframe.
Installations without wildcard DNS retain a compatibility path proxy with the
known limitations that a browser router can still observe its mount prefix and
that its longer-lived access bearer remains in rewritten preview URLs. Host
mode is the security-recommended production configuration.

E2B execution is fail-closed. A normal E2B API key is sufficient, but the
service does not enable it until a browser setup request has created a
temporary sandbox, bootstrapped the locked project and relay users,
validated the relay path, and removed the sandbox. There is no direct ingress
path to the project server and no automatic local execution mode if the key,
template, sandbox, relay, or provider is unavailable. The control plane does
not copy Anthropic, GitHub, auth, mail, encryption, or E2B secrets into a
project environment.

Git operations are serialised per project with an in-process mutex because
concurrent chat turns used to race on `.git/index.lock`. Before and after every
Git invocation, Quillra rebuilds repository-local Git configuration from a
strict inert allowlist. This removes executable configuration left by older
releases, including fsmonitor hooks, filters, external diff and merge drivers,
includes, aliases, credential helpers, proxies, and SSH commands.

## Frontend (`packages/web`)

### Entrypoint and routing

`src/main.tsx` renders `<App />`. `src/App.tsx` is the router:

```
/                 -> Login (if no session) or Dashboard (if session)
/setup            -> first-run wizard, gated by /api/setup/status
/impressum         -> public legal page
/login             -> passwordless owner and team login
/accept-invite     -> legacy token invite acceptance
/c/:projectId      -> branded client email-code login
/dashboard        -> project list
/p/:projectId     -> Editor (chat + preview)
/p/:projectId/settings  -> ProjectSettings
/admin            -> InstanceSettings (owner-only tabs)
/billing          -> Billing (a paying admin's AI balance, usage per client, website fee)
```

Session state is checked centrally in `components/templates/SetupGate.tsx`
and `components/templates/RequireAuth.tsx`. Pages trust that if they render,
the user is authenticated.

### Atomic design

Components are grouped by complexity. The rule of thumb is how much state
and orchestration a component owns, not how big its JSX is:

```
components/
  atoms/        single-purpose UI primitives (Button, Input, Modal,
                Spinner, Heading, LogoMark, Textarea)
  molecules/    a handful of atoms with one clear job
                (ChatBubble, AskCard, CheckpointCard, SecretField, Tabs,
                 CopyMessageButton, PresenceAvatars, ToolEventRow)
  organisms/    feature-sized building blocks (ChatTranscript,
                ChatComposer, PreviewPane, ProjectCard, ProjectHeader,
                AppHeader, AvatarDropdown, MigrationBanner, etc.)
  templates/    auth and setup gates (RequireAuth, SetupGate)
```

When a page's JSX grows past ~200 lines, it's a sign to extract the major
sections into organisms. Examples already done:

```
organisms/setup/            the six first-run wizard steps
organisms/editor/           chat panel, preview panel, publish modal, hooks
organisms/project-settings/ stacked settings sections
organisms/instance-settings/ the owner-only settings tabs
```

### Pages (`src/pages/`)

Pages own routing and top-level state. They compose organisms and pass
callbacks down. The current set of page files averages around 150 lines
because the heavy lifting sits in organisms.

### Data layer (`src/lib/`, `src/hooks/`)

- `lib/api.ts` - `apiJson<T>(path, init?)` fetch wrapper with automatic
  session handling and typed JSON parsing.
- `lib/chat-store.ts` - Zustand store holding chat lines, per-project
  cost totals, and the per-turn tool event buffer. The websocket client
  writes to it; React reads via selectors.
- `lib/auth-client.ts` - Better Auth client wrapper.
- `lib/cn.ts` - `clsx` + `tailwind-merge`.
- `hooks/useProjectChat.ts` - opens the WS connection, pushes frames into
  the store, exposes `{lines, busy, error, send}`.
- `hooks/useProjectPresence.ts` - presence heartbeat.
- `hooks/useCurrentUser.ts` - session + user info via `/api/session`.

### i18n

`i18n/dictionaries.ts` holds English and German strings side by side.
`i18n/i18n.tsx` exports `useT()`. Every user-visible string in new code
goes through a dictionary key.

## Cross-cutting concerns

### Auth

Three session types flow through the same middleware:

- **Owner / team** sessions from passwordless email-code cookies. On an empty
  instance, the first verified address becomes the owner; later addresses must
  already belong to a member or have a pending invite.
- **Client** sessions from a custom cookie issued by `/api/clients/verify-code`.
  Scoped to one project; no GitHub account required. This credential never
  inherits the underlying user row's instance role, so even an owner who also
  has a client membership receives only project-client authority from it.
- **Anonymous** for public endpoints like `/api/instance` and
  `/api/setup/status`.

The middleware populates `c.get("user")` and optionally
`c.get("clientSession")`. Handlers call `requireUser(c)` or check the
client session themselves. Global admin, setup, GitHub, and team-management
guards reject client sessions explicitly.

### Permissions

Every project member has a role (`admin`, `editor`, or `client`). The agent's
tool allow-list is derived from the role in `services/agent-permissions.ts`.
Roles that can run commands receive an E2B-backed MCP tool, never local Bash.

The rules are enforced in a `PreToolUse` hook (`buildToolGateHooks`), which the
Agent SDK runs before every tool call in every permission mode and which
blocks the call if the hook itself fails. `canUseTool` carries the same rules
as a second layer. Agent sessions run in the SDK's `default` permission mode
and must never use `bypassPermissions`, which approves calls without
consulting `canUseTool`.

- `admin`: full control inside the project workspace, including commands.
- `editor`: may write any file outside the fixed project setup. No commands.
- `client`: may write site files (content, images, pages, components, styles)
  inside the site's source folders and outside the fixed project setup. No
  commands. Uploaded files are stored as content or media only.

The fixed project setup is what decides how the site is built, deployed and
served: CI and deployment files, shell scripts, dependency manifests and
lockfiles, tool and framework configuration, hidden files, and server-side
code (API routes, middleware, server directories). `fixedSetupArea()` in
`agent-permissions.ts` classifies a path, and the denial message instructs the
agent to tell the user that this part is fixed by design. `FIXED_SETUP_HINT`
in `agent-prompts.ts` gives the agent the same boundary up front.

### Usage and spend caps

`services/usage-limits.ts` reads from three scopes in order: per-user
override, per-role default, global default. The websocket handler consults
`shouldBlockRun(...)` before starting an agent turn. The owner exemption applies
only to an owner/team session, never to a project-scoped client cookie.
Crossing a warn or hard
threshold fires a dedupe-guarded email once per user per month.

### Finding and starting the site

A repository's site is not always at its root. `services/app-detection.ts`
lists the root and every workspace package (pnpm, npm and yarn workspaces),
keeps the folders that look like a website, and picks the best one; a project
can pin the folder (`projects.app_dir`). `resolveDevCommand` builds the start
command for that folder, and every preview is started inside it with `PORT`,
`HOST` and `BASE_PATH` set, which generated project templates require.
Framework info and the upload folder follow the same choice.

If a dev server still exits before its preview ever became ready,
`services/preview-autoconfig.ts` makes one attempt per repository state: a
read-only analysis run proposes a folder and command, Quillra restarts the
preview with them, and keeps them only if the preview becomes ready. The
result is marked as automatic in the project settings. A command an admin
wrote is never replaced.

### Billing

Optional Stripe billing has two parts. `services/billing.ts` decides who pays
and invoices the monthly fee per active website: `projects.billing_user_id`
names the paying admin, the id is copied onto every `agent_runs` row while
billing is enabled, and the daily run claims a `(user, period)` row in
`billing_invoices` before it calls Stripe. `services/billing-balance.ts` holds
the prepaid AI balance as a ledger (`billing_ledger`): free credit per
website, Stripe top-ups and one negative entry per run, each booked once
through a unique reference. A website's free credit is booked when its first
fee (`billing_site_activations`, invoiced at creation) is paid. The chat
refuses a run when the admin's balance is used up or the website reached the
monthly budget its admin set, and each booking checks the admin's warning levels and mails
them. `services/billing-stripe.ts` wraps the Stripe calls behind an
interface, and `routes/billing.ts` serves both parts. Details are in
[docs/billing.md](docs/billing.md).

### GitHub

Quillra uses a GitHub App, never a personal access token. The App is created
once at install time from the first-run wizard (a manifest flow). Each Quillra
user authorizes that App separately. The encrypted user token is used only to
list the intersection of App installations and repositories that the user can
personally access; read-only repositories are excluded from project creation.
Because the App requests `contents:write`, the user token is itself
write-capable and remains a control-plane credential even though Quillra uses
it only for discovery and access checks.

Projects persist GitHub's immutable repository and installation ids in addition
to the display name. Clone and fetch mint a read token, while publish mints a
write token, each restricted to exactly that repository id and cached
separately. Quillra does not persist those transient tokens in Git remotes or
forward them to E2B. GitHub operations stay in the control plane with hooks,
filters, and credential persistence disabled. Repository commands run in the
project's E2B sandbox without GitHub credentials.

Project membership, not a shared owner credential, controls who can work with a
repository. Clients do not need a GitHub connection. When their role allows
publish, Quillra uses an exact-repository installation token and the App bot
commit identity without exposing the token or the connecting user's other
repositories.
`services/github-app.ts` handles App JWTs and installation tokens;
`services/github-user-connection.ts` handles user authorization and discovery;
`services/github-rest.ts` performs user-scoped metadata requests.

### Email

The mailer supports Resend and any SMTP provider. A solo owner can run without
one by proving server access during sign-in. Invited team members and clients
need a configured provider so their one-time codes can be delivered. All mail
renders through a single branded template with a text fallback so it survives
Outlook and Gmail rendering.

## Tooling

- **Biome** is the only linter and formatter. `biome.json` sits at the repo
  root and applies to both packages.
- **TypeScript** strict mode is enforced everywhere. Errors are fixed, never
  silenced with `any`.
- **Turbo** runs `dev`, `build`, and `typecheck` across packages with
  caching.
- **`scripts/check-em-dashes.mjs`** fails the build if any source file
  contains a U+2014 character. The project style is ASCII punctuation only.
- **GitHub Actions** (`.github/workflows/ci.yml`) runs typecheck, lint, the
  prose-style guard, unit tests, production signup E2E, a Docker build, and a
  container startup smoke test on every push and pull request.

## Where to add things

- **A new chat feature.** `packages/api/src/ws/chat-handler.ts` for the
  server side, `packages/web/src/lib/chat-store.ts` for the client event
  handling, and a new molecule or organism for the UI.
- **A new agent tool.** Add it to `services/agent-diagnostics-tools.ts` (or
  a new MCP server file) and allow-list it in `services/agent-permissions.ts`.
- **A new API endpoint on an existing resource.** Find the right sub-router
  under `routes/projects/` and add a handler. Keep it under 50 lines.
- **A new settings tab for the owner.** Add an organism under
  `components/organisms/instance-settings/` and a tab id to the page.
- **A new page.** Add a file under `src/pages/`, wire it into `App.tsx`,
  and follow the 200-line rule: anything bigger belongs in organisms.
- **A new email.** Add a function to `services/email-templates.ts` that
  calls `renderBrandedEmail` and a sender in the service that needs it.

## Things that are deliberately not here

- **A headless CMS layer.** The repo is the database.
- **A build step on publish.** Publish is `git push`, and the customer's
  existing CI handles the rest.
- **A multi-tenant cloud service from this codebase.** The managed SaaS at
  quillra.com runs this same code plus deployment glue we do not publish in
  this repository.
  A self-hosted control plane with project-scoped membership and E2B execution
  isolation is the primary shape.
## Tests

Vitest runs unit tests from `packages/api`. Test files live next to the
module they cover as `*.test.ts`:

```
services/crypto.test.ts              AES-GCM wrapper, key resolution, tampering
services/framework-registry.test.ts  manifest and config-file detection
services/agent-humanizer.test.ts     tool-call to plain-language translation
```

`pnpm test` runs the Vitest suites across the workspace via Turbo, including
fresh-database and passwordless-auth integration coverage. `pnpm test:e2e`
builds the production application, launches it against an empty temporary
Postgres database and local SMTP server, and uses Playwright to complete owner,
collaborator, and client signup. Both run on every PR via the CI workflow.
