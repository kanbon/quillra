import { relations } from "drizzle-orm";
import { boolean, index, pgTable, text } from "drizzle-orm/pg-core";
import { timestampMs } from "./columns.js";

export type InstanceRole = "owner" | "member";

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("emailVerified").default(false).notNull(),
  image: text("image"),
  instanceRole: text("instance_role").$type<InstanceRole>(),
  /** UI language preference, e.g. "en" / "de" */
  language: text("language"),
  /** When truthy, the monthly usage report scheduler emails this user a
   *  summary of their site's usage on the 1st of every month. Opt-in;
   *  operators flip it on per client for weiterverrechnung. */
  monthlyUsageReportsEnabled: boolean("monthly_usage_reports_enabled")
    .default(false)
    .notNull(),
  createdAt: timestampMs("createdAt")
    .defaultNow()
    .notNull(),
  updatedAt: timestampMs("updatedAt")
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
});

export const session = pgTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestampMs("expiresAt").notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestampMs("createdAt")
      .defaultNow()
      .notNull(),
    updatedAt: timestampMs("updatedAt")
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    ipAddress: text("ipAddress"),
    userAgent: text("userAgent"),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [index("session_userId_idx").on(table.userId)],
);

export const account = pgTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("accountId").notNull(),
    providerId: text("providerId").notNull(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("accessToken"),
    refreshToken: text("refreshToken"),
    idToken: text("idToken"),
    accessTokenExpiresAt: timestampMs("accessTokenExpiresAt"),
    refreshTokenExpiresAt: timestampMs("refreshTokenExpiresAt"),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestampMs("createdAt")
      .defaultNow()
      .notNull(),
    updatedAt: timestampMs("updatedAt")
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("account_userId_idx").on(table.userId)],
);

export const verification = pgTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestampMs("expiresAt").notNull(),
    createdAt: timestampMs("createdAt")
      .defaultNow()
      .notNull(),
    updatedAt: timestampMs("updatedAt")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)],
);

export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, {
    fields: [session.userId],
    references: [user.id],
  }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, {
    fields: [account.userId],
    references: [user.id],
  }),
}));
