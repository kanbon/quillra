import { and, asc, desc, eq, gt, sql } from "drizzle-orm";
import { Hono } from "hono";
import { user } from "../../db/auth-schema.js";
import { db } from "../../db/index.js";
import { agentRuns, chatEvents, conversations, messages } from "../../db/schema.js";
import { memberForProject, requireUser, type Variables } from "./shared.js";

function parseEventPayload(payload: string | null): Record<string, unknown> | null {
  if (!payload) return null;
  try {
    const parsed = JSON.parse(payload) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export const chatRouter = new Hono<{ Variables: Variables }>()
  .get("/:id/conversations", async (c) => {
    const r = await requireUser(c);
    if ("error" in r) return r.error;
    const projectId = c.req.param("id");
    const m = await memberForProject(r.user.id, projectId);
    if (!m) return c.json({ error: "Not found" }, 404);

    // Visibility rules:
    //   - clients only see their own conversations
    //   - admins / editors see every conversation in the
    //     project, with an optional ?userId=... filter for the UI's
    //     "show only this person" dropdown
    const filterUserId = c.req.query("userId");
    const whereExpr =
      m.role === "client"
        ? and(eq(conversations.projectId, projectId), eq(conversations.createdByUserId, r.user.id))
        : filterUserId
          ? and(
              eq(conversations.projectId, projectId),
              eq(conversations.createdByUserId, filterUserId),
            )
          : eq(conversations.projectId, projectId);

    const rows = await db
      .select({
        id: conversations.id,
        title: conversations.title,
        updatedAt: conversations.updatedAt,
        createdByUserId: conversations.createdByUserId,
      })
      .from(conversations)
      .where(whereExpr)
      .orderBy(desc(conversations.updatedAt))
      .limit(100);

    // Enrich with the creator's name/email so the UI can show who wrote
    // each chat without a second round-trip. Only do the join for non-
    // client roles, clients already know it's all themselves.
    type Author = { id: string; name: string; email: string; image: string | null };
    const authors = new Map<string, Author>();
    if (m.role !== "client") {
      const uniqueUserIds = Array.from(
        new Set(rows.map((r) => r.createdByUserId).filter((v): v is string => !!v)),
      );
      if (uniqueUserIds.length > 0) {
        const users = await db
          .select({ id: user.id, name: user.name, email: user.email, image: user.image })
          .from(user);
        for (const u of users) {
          if (uniqueUserIds.includes(u.id)) authors.set(u.id, u);
        }
      }
    }

    return c.json({
      viewerRole: m.role,
      canSeeAll: m.role !== "client",
      conversations: rows.map((x) => ({
        id: x.id,
        title: x.title,
        updatedAt: x.updatedAt.getTime(),
        createdByUserId: x.createdByUserId,
        author: x.createdByUserId ? (authors.get(x.createdByUserId) ?? null) : null,
      })),
    });
  })
  .get("/:id/messages", async (c) => {
    const r = await requireUser(c);
    if ("error" in r) return r.error;
    const projectId = c.req.param("id");
    const m = await memberForProject(r.user.id, projectId);
    if (!m) return c.json({ error: "Not found" }, 404);
    const conversationId = c.req.query("conversationId");
    const rawAfter = c.req.query("after");
    const parsedAfter = rawAfter === undefined ? 0 : Number.parseInt(rawAfter, 10);
    const after = Number.isSafeInteger(parsedAfter) && parsedAfter >= 0 ? parsedAfter : 0;
    const projectMessageWhere = conversationId
      ? and(eq(messages.projectId, projectId), eq(messages.conversationId, conversationId))
      : eq(messages.projectId, projectId);

    // A selected conversation is its own pagination boundary, return its full
    // compatibility history in chronological order. The old project-wide
    // fallback remains capped because it can span every conversation. Cursor
    // pages after the first carry only events so legacy rows are not repeated
    // on every 500-event page.
    const rows =
      after > 0
        ? []
        : conversationId
          ? m.role === "client"
            ? (
                await db
                  .select({ message: messages })
                  .from(messages)
                  .innerJoin(
                    conversations,
                    and(
                      eq(conversations.id, messages.conversationId),
                      eq(conversations.projectId, projectId),
                    ),
                  )
                  .where(and(projectMessageWhere, eq(conversations.createdByUserId, r.user.id)))
                  .orderBy(asc(messages.id))
              ).map(({ message }) => message)
            : await db.select().from(messages).where(projectMessageWhere).orderBy(asc(messages.id))
          : m.role === "client"
            ? (
                await db
                  .select({ message: messages })
                  .from(messages)
                  .innerJoin(
                    conversations,
                    and(
                      eq(conversations.id, messages.conversationId),
                      eq(conversations.projectId, projectId),
                    ),
                  )
                  .where(and(projectMessageWhere, eq(conversations.createdByUserId, r.user.id)))
                  .orderBy(desc(messages.id))
                  .limit(100)
              )
                .map(({ message }) => message)
                .reverse()
            : (
                await db
                  .select()
                  .from(messages)
                  .where(projectMessageWhere)
                  .orderBy(desc(messages.id))
                  .limit(100)
              ).reverse();

    const rawLimit = c.req.query("limit");
    const parsedLimit = rawLimit === undefined ? null : Number.parseInt(rawLimit, 10);
    const eventLimit =
      parsedLimit !== null && Number.isSafeInteger(parsedLimit) && parsedLimit > 0
        ? Math.min(parsedLimit, 500)
        : null;

    // Rich events are conversation-scoped. Returning no project-wide event
    // firehose keeps the existing no-conversation endpoint bounded while a
    // selected conversation can hydrate completely or catch up from a cursor.
    const eventWhere = conversationId
      ? and(
          eq(chatEvents.projectId, projectId),
          eq(chatEvents.conversationId, conversationId),
          gt(chatEvents.id, after),
        )
      : null;
    const allEventRows = await (async () => {
      if (!eventWhere) return [];
      if (m.role === "client") {
        const query = db
          .select({ event: chatEvents })
          .from(chatEvents)
          .innerJoin(
            conversations,
            and(
              eq(conversations.id, chatEvents.conversationId),
              eq(conversations.projectId, projectId),
            ),
          )
          .where(and(eventWhere, eq(conversations.createdByUserId, r.user.id)))
          .orderBy(asc(chatEvents.id));
        const result = eventLimit === null ? await query : await query.limit(eventLimit + 1);
        return result.map(({ event }) => event);
      }
      const query = db.select().from(chatEvents).where(eventWhere).orderBy(asc(chatEvents.id));
      return eventLimit === null ? await query : await query.limit(eventLimit + 1);
    })();
    const selectedEventRows =
      eventLimit === null ? allEventRows : allEventRows.slice(0, eventLimit);
    const hasMore = eventLimit !== null && allEventRows.length > selectedEventRows.length;

    return c.json({
      messages: rows.map((x) => {
        let attachments: { path: string; originalName: string }[] | undefined;
        if (x.attachments) {
          try {
            attachments = JSON.parse(x.attachments);
          } catch {
            /* ignore */
          }
        }
        return {
          id: x.id,
          role: x.role,
          content: x.content,
          conversationId: x.conversationId,
          createdAt: x.createdAt.getTime(),
          attachments,
        };
      }),
      events: selectedEventRows.map((event) => ({
        id: event.eventId,
        cursor: event.id,
        turnId: event.turnId,
        sequence: event.turnSequence,
        kind: event.kind,
        content: event.content,
        payload: parseEventPayload(event.payload),
        createdAt: event.createdAt.getTime(),
      })),
      nextCursor: selectedEventRows.at(-1)?.id ?? after,
      hasMore,
    });
  })
  /**
   * Running cost total for a single conversation. Used to seed the
   * "this chat" counter on the cost checkpoint card so reloads don't
   * reset it to zero. Sums the `cost_usd` column of agent_runs for the
   * given conversation only, same CAST pattern as the Usage tab
   * aggregation.
   */
  .get("/:id/conversations/:convId/cost-total", async (c) => {
    const r = await requireUser(c);
    if ("error" in r) return r.error;
    const projectId = c.req.param("id");
    const convId = c.req.param("convId");
    const m = await memberForProject(r.user.id, projectId);
    if (!m) return c.json({ error: "Not found" }, 404);
    const [conv] = await db
      .select({ id: conversations.id, createdByUserId: conversations.createdByUserId })
      .from(conversations)
      .where(and(eq(conversations.id, convId), eq(conversations.projectId, projectId)))
      .limit(1);
    if (!conv || (m.role === "client" && conv.createdByUserId !== r.user.id)) {
      return c.json({ error: "Not found" }, 404);
    }
    const [row] = await db
      .select({
        total: sql<number>`coalesce(sum(${agentRuns.costUsd}::double precision), 0)::double precision`,
      })
      .from(agentRuns)
      .where(and(eq(agentRuns.conversationId, convId), eq(agentRuns.projectId, projectId)));
    return c.json({ totalCostUsd: row?.total ?? 0 });
  });
