/**
 * Every project member edits in a private draft: their own Git working copy,
 * E2B sandbox and live preview. Changes reach other members only when they
 * are published to the project's branch on GitHub.
 *
 * A draft is addressed by a workspace id, `<projectId>.<userId>`. The
 * workspace, sandbox and preview layers key their state by that id and treat
 * it as opaque. Code that needs the project itself (database rows, GitHub
 * tokens, membership checks) converts it back with `workspaceProjectId()`.
 * A bare project id is still a valid workspace id: it names the project as a
 * whole, which is what project deletion and repository rebinding operate on.
 *
 * Both parts are nanoid-style identifiers, which never contain a dot. A
 * workspace id that is used where a project id is expected matches no
 * database row, so a mix-up fails closed.
 */

const ID_PART = /^[A-Za-z0-9_-]+$/;
const SEPARATOR = ".";

export function memberWorkspaceId(projectId: string, userId: string): string {
  if (!ID_PART.test(projectId)) throw new Error("Invalid project id");
  if (!ID_PART.test(userId)) throw new Error("Invalid user id");
  return `${projectId}${SEPARATOR}${userId}`;
}

export function parseWorkspaceId(workspaceId: string): {
  projectId: string;
  userId: string | null;
} {
  const separatorIndex = workspaceId.indexOf(SEPARATOR);
  if (separatorIndex === -1) {
    if (!ID_PART.test(workspaceId)) throw new Error("Invalid workspace id");
    return { projectId: workspaceId, userId: null };
  }
  const projectId = workspaceId.slice(0, separatorIndex);
  const userId = workspaceId.slice(separatorIndex + 1);
  if (!ID_PART.test(projectId) || !ID_PART.test(userId)) throw new Error("Invalid workspace id");
  return { projectId, userId };
}

/** The project a workspace belongs to. Accepts a bare project id unchanged. */
export function workspaceProjectId(workspaceId: string): string {
  return parseWorkspaceId(workspaceId).projectId;
}

/** The member who owns a draft workspace, or null for a bare project id. */
export function workspaceUserId(workspaceId: string): string | null {
  return parseWorkspaceId(workspaceId).userId;
}

export function isMemberWorkspaceOf(workspaceId: string, projectId: string): boolean {
  const parsed = parseWorkspaceId(workspaceId);
  return parsed.projectId === projectId && parsed.userId !== null;
}
