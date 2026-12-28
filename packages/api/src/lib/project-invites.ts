import { and, asc, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
  type ProjectRole,
  instanceInvites,
  projectInvites,
  projectMembers,
} from "../db/app-schema.js";
import { user } from "../db/auth-schema.js";
import { type DatabaseExecutor, type Transaction, db } from "../db/index.js";
import { lockForTransaction } from "../db/locks.js";
import { emailEquals, normalizeEmail } from "./email.js";

type InviteAudience = "team" | "client";

type PendingProjectInvite = {
  id: string;
  projectId: string;
  name: string | null;
  role: ProjectRole;
  invitedByUserId: string;
  expiresAt: Date;
};

type LoginUser = {
  id: string;
  instanceRole: "owner" | "member" | null;
};

const pendingInviteColumns = {
  id: projectInvites.id,
  projectId: projectInvites.projectId,
  name: projectInvites.name,
  role: projectInvites.role,
  invitedByUserId: projectInvites.invitedByUserId,
  expiresAt: projectInvites.expiresAt,
};

function audienceRoles(audience: InviteAudience): ProjectRole[] {
  return audience === "client" ? ["client"] : ["admin", "editor"];
}

/**
 * Every acceptance path for one address runs under the same lock, so two
 * concurrent sign-ins cannot both create the user or both grant a membership.
 */
async function lockInviteAcceptance(transaction: Transaction, email: string): Promise<void> {
  await lockForTransaction(transaction, `invite-acceptance:${normalizeEmail(email)}`);
}

async function findLoginUser(
  executor: DatabaseExecutor,
  email: string,
): Promise<LoginUser | undefined> {
  const [row] = await executor
    .select({ id: user.id, instanceRole: user.instanceRole })
    .from(user)
    .where(emailEquals(user.email, email))
    .orderBy(sql`case when ${user.instanceRole} is null then 1 else 0 end`, user.createdAt, user.id)
    .limit(1);
  return row;
}

async function findPendingInvites(
  executor: DatabaseExecutor,
  email: string,
  audience: InviteAudience,
  now: Date,
  projectId?: string,
): Promise<PendingProjectInvite[]> {
  return executor
    .select(pendingInviteColumns)
    .from(projectInvites)
    .where(
      and(
        emailEquals(projectInvites.email, email),
        isNull(projectInvites.acceptedAt),
        gt(projectInvites.expiresAt, now),
        inArray(projectInvites.role, audienceRoles(audience)),
        projectId ? eq(projectInvites.projectId, projectId) : undefined,
      ),
    )
    .orderBy(
      asc(projectInvites.projectId),
      desc(projectInvites.expiresAt),
      desc(projectInvites.id),
    );
}

async function ensureUser(
  transaction: Transaction,
  email: string,
  audience: InviteAudience,
  now: Date,
  invitedName?: string | null,
): Promise<LoginUser> {
  const existing = await findLoginUser(transaction, email);
  if (existing) {
    await transaction
      .update(user)
      .set({
        emailVerified: true,
        instanceRole:
          audience === "team" ? sql`coalesce(${user.instanceRole}, 'member')` : user.instanceRole,
        updatedAt: now,
      })
      .where(eq(user.id, existing.id));
    return audience === "team" && !existing.instanceRole
      ? { ...existing, instanceRole: "member" }
      : existing;
  }

  const normalizedEmail = normalizeEmail(email);
  const id = nanoid();
  await transaction.insert(user).values({
    id,
    name: invitedName?.trim() || normalizedEmail.split("@")[0] || normalizedEmail,
    email: normalizedEmail,
    emailVerified: true,
    instanceRole: audience === "team" ? "member" : null,
    createdAt: now,
    updatedAt: now,
  });
  return { id, instanceRole: audience === "team" ? "member" : null };
}

async function existingMembershipRole(
  executor: DatabaseExecutor,
  projectId: string,
  userId: string,
): Promise<ProjectRole | null> {
  const [row] = await executor
    .select({ role: projectMembers.role })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId)))
    .orderBy(projectMembers.createdAt, projectMembers.id)
    .limit(1);
  return row?.role ?? null;
}

async function grantInvites(
  transaction: Transaction,
  userId: string,
  invites: PendingProjectInvite[],
  now: Date,
): Promise<void> {
  const selectedByProject = new Map<string, PendingProjectInvite>();
  for (const invite of invites) {
    if (!selectedByProject.has(invite.projectId)) selectedByProject.set(invite.projectId, invite);
  }

  for (const invite of selectedByProject.values()) {
    const existingRole = await existingMembershipRole(transaction, invite.projectId, userId);
    if (!existingRole) {
      await transaction.insert(projectMembers).values({
        id: nanoid(),
        projectId: invite.projectId,
        userId,
        role: invite.role,
        invitedByUserId: invite.invitedByUserId,
        createdAt: now,
      });
    }

    // The most recently expiring duplicate determines the role. An
    // established membership is deliberately never rewritten here.
  }

  if (invites.length > 0) {
    await transaction
      .update(projectInvites)
      .set({ acceptedAt: now })
      .where(
        and(
          inArray(
            projectInvites.id,
            invites.map((invite) => invite.id),
          ),
          isNull(projectInvites.acceptedAt),
          gt(projectInvites.expiresAt, now),
        ),
      );
  }
}

export async function hasValidPendingTeamProjectInvite(email: string): Promise<boolean> {
  return (await findPendingInvites(db, email, "team", new Date())).length > 0;
}

export async function hasValidPendingClientProjectInvite(
  email: string,
  projectId: string,
): Promise<boolean> {
  return (await findPendingInvites(db, email, "client", new Date(), projectId)).length > 0;
}

export async function findExistingClientMember(
  email: string,
  projectId: string,
  executor: DatabaseExecutor = db,
): Promise<string | null> {
  const [row] = await executor
    .select({ id: user.id })
    .from(user)
    .innerJoin(projectMembers, eq(projectMembers.userId, user.id))
    .where(
      and(
        emailEquals(user.email, email),
        eq(projectMembers.projectId, projectId),
        eq(projectMembers.role, "client"),
      ),
    )
    .orderBy(projectMembers.createdAt, projectMembers.id)
    .limit(1);
  return row?.id ?? null;
}

/**
 * Accept all currently valid team invitations for an OTP-verified address.
 * User promotion, project memberships, and invite consumption share one
 * transaction, so none can become visible on its own.
 */
export async function acceptTeamLoginInvites(email: string): Promise<string | null> {
  return db.transaction(async (transaction) => {
    await lockInviteAcceptance(transaction, email);
    const now = new Date();
    const existing = await findLoginUser(transaction, email);
    const pendingProjectInvites = await findPendingInvites(transaction, email, "team", now);
    const pendingInstanceInvite = and(
      emailEquals(instanceInvites.email, email),
      isNull(instanceInvites.acceptedAt),
      gt(instanceInvites.expiresAt, now),
    );
    const pendingInstanceInvites = await transaction
      .select({ id: instanceInvites.id })
      .from(instanceInvites)
      .where(pendingInstanceInvite);

    if (
      !existing?.instanceRole &&
      pendingProjectInvites.length === 0 &&
      pendingInstanceInvites.length === 0
    ) {
      return null;
    }

    const acceptedUser = await ensureUser(
      transaction,
      email,
      "team",
      now,
      pendingProjectInvites[0]?.name,
    );
    await grantInvites(transaction, acceptedUser.id, pendingProjectInvites, now);
    if (pendingInstanceInvites.length > 0) {
      await transaction
        .update(instanceInvites)
        .set({ acceptedAt: now })
        .where(pendingInstanceInvite);
    }
    return acceptedUser.id;
  });
}

/** Accept a client invitation only after its project-scoped OTP was verified. */
export async function acceptClientLoginInvite(
  email: string,
  projectId: string,
): Promise<string | null> {
  return db.transaction(async (transaction) => {
    await lockInviteAcceptance(transaction, email);
    const currentMember = await findExistingClientMember(email, projectId, transaction);
    if (currentMember) return currentMember;

    const now = new Date();
    const invites = await findPendingInvites(transaction, email, "client", now, projectId);
    if (invites.length === 0) return null;

    const acceptedUser = await ensureUser(transaction, email, "client", now, invites[0]?.name);
    const existingRole = await existingMembershipRole(transaction, projectId, acceptedUser.id);
    if (existingRole && existingRole !== "client") return null;

    await grantInvites(transaction, acceptedUser.id, invites, now);
    return acceptedUser.id;
  });
}

/** Atomic legacy token acceptance for an already authenticated user. */
export async function acceptProjectInviteToken(
  tokenHash: string,
  email: string,
  userId: string,
): Promise<{ projectId: string } | null> {
  return db.transaction(async (transaction) => {
    await lockInviteAcceptance(transaction, email);
    const now = new Date();
    const [invite] = await transaction
      .select(pendingInviteColumns)
      .from(projectInvites)
      .where(
        and(
          eq(projectInvites.tokenHash, tokenHash),
          emailEquals(projectInvites.email, email),
          isNull(projectInvites.acceptedAt),
          gt(projectInvites.expiresAt, now),
        ),
      )
      .limit(1);
    if (!invite) return null;

    if (invite.role !== "client") {
      await transaction
        .update(user)
        .set({ instanceRole: sql`coalesce(${user.instanceRole}, 'member')`, updatedAt: now })
        .where(eq(user.id, userId));
    }
    await grantInvites(transaction, userId, [invite], now);
    return { projectId: invite.projectId };
  });
}
