import { sql } from "drizzle-orm";
import type { InferSelectModel } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  bigint,
  bigserial,
  index,
  integer,
  jsonb,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import type { JsonObject } from "@chia/utils/json";

import { timestamps, softDelete } from "../libs/common.schema.ts";

import { feedDrafts } from "./contents.schema.ts";
import { agentSchema } from "./table.ts";
import { user } from "./user.schema.ts";

/**
 * What the site knows about an agent session, in the `agent` schema, unprefixed. The conversation
 * itself (messages, runs, approvals) is Motoko's, in the `motoko` schema it migrates itself.
 */

/**
 * Application-generated uuid; ids travel through model context and the event stream, so they must be opaque.
 */
export const agentSessions = agentSchema.table(
  "session",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** Stable runtime registry key, e.g. `writing` or `site-assistant`. */
    kind: text("kind").notNull(),
    title: text("title"),
    /** Set together when the caller pinned a model; `null` follows the kind's effective default at each turn. */
    providerId: text("provider_id"),
    modelId: text("model_id"),
    thinkingLevel: text("thinking_level"),
    /** Tool tiers the operator pre-approved for this session, e.g. `["draft"]`. */
    autoApprove: jsonb("auto_approve").$type<string[]>().notNull().default([]),
    /**
     * The Motoko instance, of the kind's agent, that holds the conversation, and its session there.
     * Each instance holds one: a rewind imports the kept history into a new one.
     */
    instance: text("instance").notNull(),
    conversationId: text("conversation_id").notNull(),
    /** When the run going on was admitted; `null` while the session is idle or waits for the operator. */
    runningSince: timestamp("running_since", {
      withTimezone: true,
      mode: "date",
    }),
    /** SET NULL on source delete. */
    forkedFromSessionId: text("forked_from_session_id").references(
      (): AnyPgColumn => agentSessions.id,
      { onDelete: "set null" }
    ),
    ...timestamps,
    ...softDelete,
  },
  (table) => [
    index("agent_session_user_id_idx").on(table.userId),
    index("agent_session_user_kind_idx").on(table.userId, table.kind),
    index("agent_session_deleted_at_idx").on(table.deletedAt),
    index("agent_session_updated_at_idx").on(table.updatedAt),
  ]
);

export type AgentSession = InferSelectModel<typeof agentSessions>;

/** The writing kind's extension row. The drafts a session works on hang off `writing_session_draft`. */
export const writingAgentSessions = agentSchema.table("writing_session", {
  sessionId: text("session_id")
    .primaryKey()
    .references(() => agentSessions.id, { onDelete: "cascade" }),
  /** Event cursor the last lesson extraction read up to; the next run reads what came after. */
  consolidatedCursor: text("consolidated_cursor"),
  /** When that extraction ran; draft revisions after it are the next run's operator edits. */
  consolidatedAt: timestamp("consolidated_at", {
    withTimezone: true,
    mode: "date",
  }),
  /** The delayed extraction run waiting on this session, cancelled when a newer turn reschedules it. */
  consolidationRunId: text("consolidation_run_id"),
});

export type WritingAgentSession = InferSelectModel<typeof writingAgentSessions>;

/**
 * A shared `feed_draft` the session has read or edited. A discarded draft drops its rows, so
 * a session never points at a draft that no longer exists.
 */
export const writingAgentSessionDrafts = agentSchema.table(
  "writing_session_draft",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => writingAgentSessions.sessionId, {
        onDelete: "cascade",
      }),
    draftId: integer("draft_id")
      .notNull()
      .references(() => feedDrafts.id, { onDelete: "cascade" }),
    /** Highest draft revision the agent has read; operator revisions above it are reported next turn. */
    lastSeenRevision: integer("last_seen_revision").notNull().default(0),
    /** Last time a turn or an attachment touched the draft; orders the session's drafts. */
    touchedAt: timestamp("touched_at", { withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.draftId] }),
    index("writing_session_draft_draft_idx").on(table.draftId),
  ]
);

export type WritingAgentSessionDraft = InferSelectModel<
  typeof writingAgentSessionDrafts
>;

export const AgentMemoryKind = {
  /** A page the agent read: URL, title, excerpt. Written automatically by `fetch_url`. */
  Source: "source",
  Fact: "fact",
  /** A writing preference or lesson extracted from the operator's feedback. */
  Lesson: "lesson",
} as const;

export type AgentMemoryKind =
  (typeof AgentMemoryKind)[keyof typeof AgentMemoryKind];

export const AgentMemoryStatus = {
  Active: "active",
  /** A lesson awaiting the operator's review; never injected into a prompt. */
  Pending: "pending",
  /** Retired by the operator; dropped from the index but kept for provenance. */
  Archived: "archived",
} as const;

export type AgentMemoryStatus =
  (typeof AgentMemoryStatus)[keyof typeof AgentMemoryStatus];

/**
 * Long-term memory across sessions. `id` is serial because `resource_chunk.source_id` is an integer.
 * `session_id` is provenance only and SET NULL when the session goes.
 */
export const agentMemories = agentSchema.table(
  "memory",
  {
    id: serial("id").primaryKey(),
    kind: text("kind").$type<AgentMemoryKind>().notNull(),
    status: text("status")
      .$type<AgentMemoryStatus>()
      .notNull()
      .default(AgentMemoryStatus.Active),
    /** One line; what a message's context and the dashboard list show. */
    title: text("title").notNull(),
    /** Markdown. Chunked and embedded like a post body. */
    content: text("content").notNull(),
    /** Required for a `source`, expected on a `fact`, null on a `lesson`. */
    sourceUrl: text("source_url"),
    /**
     * When a `source` page was last fetched, changed or not. `updated_at` moves only when the
     * page's content does, which is what makes a fact saved before it stale.
     */
    fetchedAt: timestamp("fetched_at", { withTimezone: true, mode: "date" }),
    sessionId: text("session_id").references(() => agentSessions.id, {
      onDelete: "set null",
    }),
    /** A pending lesson that revises this active one; approving it archives the row it points at. */
    supersedesId: integer("supersedes_id").references(
      (): AnyPgColumn => agentMemories.id,
      { onDelete: "set null" }
    ),
    /** Further sessions whose feedback repeated a pending lesson; orders the review queue. */
    reinforcements: integer("reinforcements").notNull().default(0),
    ...timestamps,
    ...softDelete,
  },
  (table) => [
    /** `fetch_url` upserts on the page URL; the predicate is what `ON CONFLICT` must repeat. */
    uniqueIndex("agent_memory_source_url_idx")
      .on(table.sourceUrl)
      .where(
        sql`${table.kind} = '${sql.raw(AgentMemoryKind.Source)}' and ${table.deletedAt} is null`
      ),
    index("agent_memory_session_id_idx").on(table.sessionId),
    index("agent_memory_kind_status_idx").on(table.kind, table.status),
  ]
);

export type AgentMemory = InferSelectModel<typeof agentMemories>;

/**
 * Operator overrides of a kind's defaults for new sessions; existing sessions are not updated.
 * Nullable LLM columns defer to the definition; an unregistered `kind` is inert.
 */
export const agentKindConfigs = agentSchema.table("kind_config", {
  kind: text("kind").primaryKey(),
  /** `CallerTier` the operator raised the kind's floor to; `null` defers to the definition. */
  minTier: integer("min_tier"),
  providerId: text("provider_id"),
  modelId: text("model_id"),
  thinkingLevel: text("thinking_level"),
  /** `null` defers to the definition; a session created with an explicit list still wins. */
  autoApprove: jsonb("auto_approve").$type<string[] | null>(),
  config: jsonb("config").$type<JsonObject>().notNull().default({}),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
    .defaultNow()
    .notNull()
    .$onUpdate(() => new Date()),
});

export type AgentKindConfig = InferSelectModel<typeof agentKindConfigs>;

/** Sampling parameters an operator may override on a task; every field optional. */
export interface AgentTaskParams {
  maxTokens?: number;
  temperature?: number;
}

/**
 * Operator overrides of a named one-shot task. `provider_id` and `model_id` are set together or not at all.
 */
export const agentTaskConfigs = agentSchema.table("task_config", {
  taskId: text("task_id").primaryKey(),
  providerId: text("provider_id"),
  modelId: text("model_id"),
  /** Replaces the task's default system prompt; `null` restores it. */
  systemPrompt: text("system_prompt"),
  params: jsonb("params").$type<AgentTaskParams>().notNull().default({}),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
    .defaultNow()
    .notNull()
    .$onUpdate(() => new Date()),
});

export type AgentTaskConfig = InferSelectModel<typeof agentTaskConfigs>;

/** The single `quota_config` row; a per-tier split is another row, not a schema change. */
export const AGENT_QUOTA_CONFIG_ID = "default";

/**
 * Usage quota for callers below `Root`. All fields nullable; `null` defers to the code default.
 * `weeklyLimitMicros` is micro-dollars, the ledger's unit.
 */
export const agentQuotaConfigs = agentSchema.table("quota_config", {
  id: text("id").primaryKey(),
  weeklyLimitMicros: bigint("weekly_limit_micros", { mode: "number" }),
  /** An IANA zone; the week resets on its Monday 00:00. */
  resetTimeZone: text("reset_time_zone"),
  /** Turns one user may have running across all their sessions; the single-replica runner's guard. */
  maxRunningTurns: integer("max_running_turns"),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
    .defaultNow()
    .notNull()
    .$onUpdate(() => new Date()),
});

export type AgentQuotaConfig = InferSelectModel<typeof agentQuotaConfigs>;

/** What produced the row: the turn, or a side job. A kind that adds a task adds its name here. */
export const AgentUsageSource = {
  Turn: "turn",
  Compaction: "compaction",
  Title: "title",
  Lessons: "lessons",
  Summary: "summary",
  Triage: "triage",
} as const;

export type AgentUsageSource =
  (typeof AgentUsageSource)[keyof typeof AgentUsageSource];

/**
 * Whose key paid for a call. `providerId` alone cannot say: the same provider serves the house
 * account and a caller's own gateway key.
 */
export const AgentCredentialSource = {
  House: "house",
  ByokGateway: "byok-gateway",
  ByokNative: "byok-native",
} as const;

export type AgentCredentialSource =
  (typeof AgentCredentialSource)[keyof typeof AgentCredentialSource];

/**
 * One billed provider call, attributed to the user. Outlives the conversation: `session_id` is SET NULL when the session goes.
 * `cost_micros` is the call's catalogue-priced `usage.cost.total` in micro-dollars; token columns are breakdown, not metering.
 */
export const agentUsageLedger = agentSchema.table(
  "usage_ledger",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => agentSessions.id, {
      onDelete: "set null",
    }),
    kind: text("kind").notNull(),
    source: text("source").$type<AgentUsageSource>().notNull(),
    providerId: text("provider_id").notNull(),
    modelId: text("model_id").notNull(),
    credentialSource: text("credential_source")
      .$type<AgentCredentialSource>()
      .notNull(),
    input: integer("input").notNull(),
    output: integer("output").notNull(),
    cacheRead: integer("cache_read").notNull(),
    cacheWrite: integer("cache_write").notNull(),
    /** Subset of `output`; only some providers report it. */
    reasoning: integer("reasoning"),
    costMicros: bigint("cost_micros", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    /** The quota read: one user's spend over a period. */
    index("agent_usage_ledger_user_created_idx").on(
      table.userId,
      table.createdAt
    ),
    index("agent_usage_ledger_session_id_idx").on(table.sessionId),
  ]
);

export type AgentUsageLedgerRow = InferSelectModel<typeof agentUsageLedger>;
