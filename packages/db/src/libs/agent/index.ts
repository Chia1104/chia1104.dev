import { and, count, desc, eq, gt, isNull, ne, sql } from "drizzle-orm";

import type { DB } from "../../client.ts";
import {
  agentSessions,
  agentUsageLedger,
  writingAgentSessionDrafts,
  writingAgentSessions,
} from "../../schemas/schema.ts";

export interface InsertAgentSessionDTO {
  id: string;
  userId: string;
  kind: string;
  instance: string;
  conversationId: string;
  title?: string | null;
  providerId?: string | null;
  modelId?: string | null;
  thinkingLevel?: string | null;
  autoApprove?: string[];
  forkedFromSessionId?: string | null;
}

export const createAgentSession = async (
  db: DB,
  input: InsertAgentSessionDTO
) => {
  const [row] = await db
    .insert(agentSessions)
    .values({
      id: input.id,
      userId: input.userId,
      kind: input.kind,
      instance: input.instance,
      conversationId: input.conversationId,
      title: input.title ?? null,
      providerId: input.providerId,
      modelId: input.modelId,
      thinkingLevel: input.thinkingLevel,
      autoApprove: input.autoApprove ?? [],
      forkedFromSessionId: input.forkedFromSessionId ?? null,
    })
    .returning();
  return row;
};

export const getAgentSession = async (db: DB, sessionId: string) =>
  await db.query.agentSessions.findFirst({ where: { id: sessionId } });

export const getAgentSessions = async (
  db: DB,
  options: {
    userId: string;
    kind?: string;
    limit?: number;
  }
) => {
  const conditions = [
    eq(agentSessions.userId, options.userId),
    isNull(agentSessions.deletedAt),
  ];
  if (options.kind) conditions.push(eq(agentSessions.kind, options.kind));

  return await db
    .select()
    .from(agentSessions)
    .where(and(...conditions))
    .orderBy(desc(agentSessions.updatedAt))
    .limit(options.limit ?? 50);
};

/** Sessions a user still has, deleted ones excluded. */
export const countAgentSessions = async (
  db: DB,
  options: { userId: string }
): Promise<number> => {
  const [row] = await db
    .select({ total: count() })
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.userId, options.userId),
        isNull(agentSessions.deletedAt)
      )
    );
  return row?.total ?? 0;
};

export interface UpdateAgentSessionDTO {
  title?: string | null;
  providerId?: string | null;
  modelId?: string | null;
  thinkingLevel?: string | null;
  autoApprove?: string[];
  instance?: string;
  conversationId?: string;
}

/** Only keys present in `patch` are written. `null` clears a nullable setting; omitting the key leaves it. */
export const updateAgentSession = async (
  db: DB,
  sessionId: string,
  patch: UpdateAgentSessionDTO
) => {
  const set: Partial<UpdateAgentSessionDTO> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) Object.assign(set, { [key]: value });
  }
  if (Object.keys(set).length === 0) return;
  await db
    .update(agentSessions)
    .set(set)
    .where(eq(agentSessions.id, sessionId));
};

/** Writes a generated title only while the session still has none, so a concurrent rename wins. Returns whether it landed. */
export const setAgentSessionTitleIfUnset = async (
  db: DB,
  sessionId: string,
  title: string
): Promise<boolean> => {
  const rows = await db
    .update(agentSessions)
    .set({ title })
    .where(and(eq(agentSessions.id, sessionId), isNull(agentSessions.title)))
    .returning({ id: agentSessions.id });
  return rows.length > 0;
};

/** A cleared session keeps its conversation. */
export const softDeleteAgentSession = async (db: DB, sessionId: string) => {
  await db
    .update(agentSessions)
    .set({ deletedAt: new Date() })
    .where(eq(agentSessions.id, sessionId));
};

/** Hard delete, with the kind's extension rows; the conversation is the caller's to delete. */
export const deleteAgentSession = async (db: DB, sessionId: string) => {
  await db.delete(agentSessions).where(eq(agentSessions.id, sessionId));
};

/** Moves a guest's sessions and ledger onto `toUserId` in one transaction so signing in does not reset quota. */
export const transferAgentOwnership = async (
  db: DB,
  options: { fromUserId: string; toUserId: string }
): Promise<void> => {
  await db.transaction(async (tx) => {
    await tx
      .update(agentSessions)
      .set({ userId: options.toUserId })
      .where(eq(agentSessions.userId, options.fromUserId));
    await tx
      .update(agentUsageLedger)
      .set({ userId: options.toUserId })
      .where(eq(agentUsageLedger.userId, options.fromUserId));
  });
};

/** Takes the user's advisory lock on this transaction, so two sessions cannot both pass a per-user check. */
export const lockAgentUser = async (tx: DB, userId: string): Promise<void> => {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`agent.user:${userId}`}))`
  );
};

/** The user's sessions whose run was admitted after `since`. */
export const countRunningAgentSessions = async (
  db: DB,
  options: { userId: string; since: Date; exceptSessionId?: string }
): Promise<number> => {
  const conditions = [
    eq(agentSessions.userId, options.userId),
    gt(agentSessions.runningSince, options.since),
  ];
  if (options.exceptSessionId) {
    conditions.push(ne(agentSessions.id, options.exceptSessionId));
  }
  const [row] = await db
    .select({ running: count() })
    .from(agentSessions)
    .where(and(...conditions));
  return row?.running ?? 0;
};

export const readAgentSessionRunning = async (
  db: DB,
  sessionId: string
): Promise<Date | null> => {
  const [row] = await db
    .select({ runningSince: agentSessions.runningSince })
    .from(agentSessions)
    .where(eq(agentSessions.id, sessionId));
  return row?.runningSince ?? null;
};

/** Changes the running mark only while it still reads `from`, so a run admitted meanwhile keeps its own. */
export const moveAgentSessionRunning = async (
  db: DB,
  sessionId: string,
  mark: { from: Date | null; to: Date | null }
) => {
  await db
    .update(agentSessions)
    .set({ runningSince: mark.to })
    .where(
      and(
        eq(agentSessions.id, sessionId),
        mark.from === null
          ? isNull(agentSessions.runningSince)
          : eq(agentSessions.runningSince, mark.from)
      )
    );
};

export const createWritingAgentSession = async (
  db: DB,
  input: { sessionId: string }
) => {
  const [row] = await db
    .insert(writingAgentSessions)
    .values({ sessionId: input.sessionId })
    .returning();
  return row;
};

export interface WritingAgentSessionDraftState {
  draftId: number;
  lastSeenRevision: number;
  touchedAt: Date;
}

export interface WritingAgentSessionState {
  sessionId: string;
  /** Drafts the session has worked on, most recently touched first. */
  drafts: WritingAgentSessionDraftState[];
}

export const getWritingAgentSession = async (
  db: DB,
  sessionId: string
): Promise<WritingAgentSessionState | null> => {
  const [row] = await db
    .select({ sessionId: writingAgentSessions.sessionId })
    .from(writingAgentSessions)
    .where(eq(writingAgentSessions.sessionId, sessionId));
  if (!row) return null;
  const drafts = await db
    .select({
      draftId: writingAgentSessionDrafts.draftId,
      lastSeenRevision: writingAgentSessionDrafts.lastSeenRevision,
      touchedAt: writingAgentSessionDrafts.touchedAt,
    })
    .from(writingAgentSessionDrafts)
    .where(eq(writingAgentSessionDrafts.sessionId, sessionId))
    .orderBy(desc(writingAgentSessionDrafts.touchedAt));
  return { sessionId: row.sessionId, drafts };
};

/**
 * Records that the session worked on these drafts now. `lastSeenRevision` only moves up: a
 * turn that read an older revision than one already recorded must not hide operator edits.
 */
export const touchWritingSessionDrafts = async (
  db: DB,
  sessionId: string,
  entries: readonly { draftId: number; lastSeenRevision?: number }[]
) => {
  if (entries.length === 0) return;
  const touchedAt = new Date();
  await db
    .insert(writingAgentSessionDrafts)
    .values(
      entries.map((entry) => ({
        sessionId,
        draftId: entry.draftId,
        lastSeenRevision: entry.lastSeenRevision ?? 0,
        touchedAt,
      }))
    )
    .onConflictDoUpdate({
      target: [
        writingAgentSessionDrafts.sessionId,
        writingAgentSessionDrafts.draftId,
      ],
      set: {
        lastSeenRevision: sql`greatest(${writingAgentSessionDrafts.lastSeenRevision}, excluded.last_seen_revision)`,
        touchedAt,
      },
    });
};

export interface WritingSessionConsolidation {
  consolidatedCursor: string | null;
  consolidatedAt: Date | null;
  consolidationRunId: string | null;
}

/** Where lesson extraction left off for one session; null when the session has no writing row. */
export const getWritingSessionConsolidation = async (
  db: DB,
  sessionId: string
): Promise<WritingSessionConsolidation | null> => {
  const [row] = await db
    .select({
      consolidatedCursor: writingAgentSessions.consolidatedCursor,
      consolidatedAt: writingAgentSessions.consolidatedAt,
      consolidationRunId: writingAgentSessions.consolidationRunId,
    })
    .from(writingAgentSessions)
    .where(eq(writingAgentSessions.sessionId, sessionId));
  return row ?? null;
};

/** Only the keys present in `patch` are written. */
export const updateWritingSessionConsolidation = async (
  db: DB,
  sessionId: string,
  patch: Partial<WritingSessionConsolidation>
) => {
  const set: Partial<WritingSessionConsolidation> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) Object.assign(set, { [key]: value });
  }
  if (Object.keys(set).length === 0) return;
  await db
    .update(writingAgentSessions)
    .set(set)
    .where(eq(writingAgentSessions.sessionId, sessionId));
};

export type WritingSessionMark = Pick<
  WritingSessionConsolidation,
  "consolidatedCursor" | "consolidatedAt"
>;

/**
 * Moves the extraction mark from `from` to `to`; false when it no longer reads `from`, so a
 * run that overlapped another writes nothing from a delta the other already consumed.
 */
export const advanceWritingSessionConsolidation = async (
  db: DB,
  sessionId: string,
  input: { from: WritingSessionMark; to: WritingSessionMark }
): Promise<boolean> => {
  const rows = await db
    .update(writingAgentSessions)
    .set(input.to)
    .where(
      and(
        eq(writingAgentSessions.sessionId, sessionId),
        input.from.consolidatedCursor === null
          ? isNull(writingAgentSessions.consolidatedCursor)
          : eq(
              writingAgentSessions.consolidatedCursor,
              input.from.consolidatedCursor
            ),
        input.from.consolidatedAt === null
          ? isNull(writingAgentSessions.consolidatedAt)
          : eq(writingAgentSessions.consolidatedAt, input.from.consolidatedAt)
      )
    )
    .returning({ sessionId: writingAgentSessions.sessionId });
  return rows.length > 0;
};

/** Sessions that worked on a draft, most recently touched first. */
export const listWritingSessionIdsForDraft = async (
  db: DB,
  draftId: number
): Promise<string[]> => {
  const rows = await db
    .select({ sessionId: writingAgentSessionDrafts.sessionId })
    .from(writingAgentSessionDrafts)
    .where(eq(writingAgentSessionDrafts.draftId, draftId))
    .orderBy(desc(writingAgentSessionDrafts.touchedAt));
  return rows.map((row) => row.sessionId);
};

/** A fork keeps working on the source session's drafts, from the same revisions. */
export const copyWritingSessionDrafts = async (
  db: DB,
  sourceSessionId: string,
  sessionId: string
) => {
  const rows = await db
    .select({
      draftId: writingAgentSessionDrafts.draftId,
      lastSeenRevision: writingAgentSessionDrafts.lastSeenRevision,
      touchedAt: writingAgentSessionDrafts.touchedAt,
    })
    .from(writingAgentSessionDrafts)
    .where(eq(writingAgentSessionDrafts.sessionId, sourceSessionId));
  if (rows.length === 0) return;
  await db
    .insert(writingAgentSessionDrafts)
    .values(rows.map((row) => ({ ...row, sessionId })))
    .onConflictDoNothing();
};
