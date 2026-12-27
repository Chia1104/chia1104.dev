import { motokoEventSchema } from "@chia1104/motoko-wire";
import { asyncIteratorObject, oc } from "@orpc/contract";
import * as z from "zod";

import { agentAttachmentInputSchema } from "@chia/agent-runtime/attachment";

import { feedDraftSchema } from "../feeds/feeds.contract";
import { withMetaSchema } from "../shared/schema";

import { agentAdminContract } from "./admin.contract";
import {
  agentModelInfoSchema,
  agentModelRefSchema,
  agentQuotaExceededSchema,
  thinkingLevelSchema,
} from "./agent.schema";

/** Kind-specific fields stay optional; the runtime selected by `agent.session.kind` owns their validation. */

export const quotaExceededError = {
  QUOTA_EXCEEDED: { data: agentQuotaExceededSchema },
} as const;

/** Refuses a new turn while the caller already has their cap of turns executing. */
export const agentTurnCapSchema = z.object({
  runningTurns: z.number().int(),
  maxRunningTurns: z.number().int(),
});

export const turnCapError = {
  TOO_MANY_REQUESTS: { data: agentTurnCapSchema },
} as const;

/**
 * `exempt` is the operator: `limitMicros` and `maxRunningTurns` are `null`, but spend and
 * running turns are still reported.
 */
export const agentUsageStandingSchema = z.object({
  exempt: z.boolean(),
  /** Micro-dollars of house spend allowed per period; `null` when exempt. */
  limitMicros: z.number().nullable(),
  usedMicros: z.number(),
  /** ISO instants; `end` is when the allowance is whole again. */
  period: z.object({ start: z.string(), end: z.string() }),
  timeZone: z.string(),
  runningTurns: z.number().int(),
  maxRunningTurns: z.number().int().nullable(),
});

export type AgentUsageStanding = z.infer<typeof agentUsageStandingSchema>;

/**
 * Tiers are per-kind policy, so the contract carries a string rather than a union. Narrowing
 * lives in each kind's package.
 */
const toolTierSchema = z.string();

export const agentSessionSummarySchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  kind: z.string(),
  modelId: z.string().nullable().optional(),
  thinkingLevel: thinkingLevelSchema.nullable().optional(),
  forkedFromSessionId: z.string().nullable().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const agentSessionDetailSchema = z.object({
  session: agentSessionSummarySchema,
  settings: z.object({
    /** The model the next turn runs on: the session's own when pinned, else `defaultModel`. */
    providerId: z.string(),
    modelId: z.string(),
    /** Whether the session names its own model rather than following the kind default. */
    modelPinned: z.boolean(),
    /** The kind's effective default as of this read; an operator may change it at any time. */
    defaultModel: agentModelRefSchema,
    thinkingLevel: thinkingLevelSchema,
    autoApprove: z.array(toolTierSchema),
  }),
  /** Writing-agent state: the shared drafts this session has worked on, most recent first. */
  drafts: z.array(feedDraftSchema).optional(),
  stats: z.object({
    /** Estimated tokens the next provider request will carry. */
    contextTokens: z.number().int().nonnegative(),
    /** Whether `compact` would condense anything; a short conversation has nothing to summarise. */
    compactable: z.boolean(),
    /** Every token processed by provider and compaction calls across the session. */
    totalTokens: z.number(),
    costTotal: z.number(),
  }),
});

/** The caller's own standing. Any session-bearing tier, guests included; nothing kind-specific. */
export const getAgentUsageContract = oc
  .errors({ UNAUTHORIZED: {} })
  .output(agentUsageStandingSchema);

export const listAgentSessionsContract = oc
  .errors({ UNAUTHORIZED: {}, FORBIDDEN: {} })
  .input(
    z
      .object({
        kind: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      })
      .optional()
  )
  .output(withMetaSchema(agentSessionSummarySchema));

export const createAgentSessionContract = oc
  .errors({ UNAUTHORIZED: {}, FORBIDDEN: {}, BAD_REQUEST: {} })
  .input(
    z.object({
      /** Agent kind is required because creation has no stored session to dispatch from. */
      kind: z.string().min(1),
      title: z.string().max(200).optional(),
      model: agentModelRefSchema.optional(),
      thinkingLevel: thinkingLevelSchema.optional(),
      autoApprove: z.array(toolTierSchema).optional(),
    })
  )
  .output(agentSessionDetailSchema);

export const getAgentSessionContract = oc
  .errors({ UNAUTHORIZED: {}, FORBIDDEN: {}, NOT_FOUND: {} })
  .input(
    z.object({
      /** Agent kind. Optional while only one is registered. */
      kind: z.string().optional(),
      sessionId: z.string(),
    })
  )
  .output(agentSessionDetailSchema);

export const deleteAgentSessionContract = oc
  .errors({ UNAUTHORIZED: {}, FORBIDDEN: {}, NOT_FOUND: {} })
  .input(
    z.object({
      /** Agent kind. Optional while only one is registered. */
      kind: z.string().optional(),
      sessionId: z.string(),
    })
  )
  .output(z.object({ sessionId: z.string() }));

export const updateAgentSessionSettingsContract = oc
  .errors({ UNAUTHORIZED: {}, FORBIDDEN: {}, NOT_FOUND: {}, BAD_REQUEST: {} })
  .input(
    z.object({
      /** Agent kind. Optional while only one is registered. */
      kind: z.string().optional(),
      sessionId: z.string(),
      title: z.string().max(200).optional(),
      /** `null` unpins the session so it follows the kind default again. */
      model: agentModelRefSchema.nullable().optional(),
      thinkingLevel: thinkingLevelSchema.optional(),
      autoApprove: z.array(toolTierSchema).optional(),
    })
  )
  .output(agentSessionDetailSchema);

/** A session named by a request; its stored kind decides the rest. */
const sessionInputSchema = z.object({
  /** Agent kind. Optional while only one is registered. */
  kind: z.string().optional(),
  sessionId: z.string(),
});

const sessionErrors = {
  UNAUTHORIZED: {},
  FORBIDDEN: {},
  NOT_FOUND: {},
} as const;

/** What anything that starts a run may be refused with. */
const runErrors = {
  ...sessionErrors,
  /** The model is not one the caller may use, or the request is malformed. */
  BAD_REQUEST: {},
  /** A run is going, or waits for the operator's decision. */
  CONFLICT: {},
  ...quotaExceededError,
  ...turnCapError,
} as const;

/** Sending the same one again returns what the first request started. */
const requestIdSchema = z.string().min(1).max(100);

const startedRunSchema = z.object({ submissionId: z.string() });

/**
 * Admits a message durably and returns. The answer arrives through `events`, so a dropped
 * connection loses the view, never the run.
 */
export const submitAgentMessageContract = oc
  .errors({
    ...runErrors,
    /** The kind's guard turned the message away; nothing was stored. */
    UNPROCESSABLE_CONTENT: {},
  })
  .input(
    sessionInputSchema.extend({
      requestId: requestIdSchema,
      /** What was typed; for a command, the line with its name. */
      text: z.string().min(1),
      command: z
        .object({
          name: z.string().min(1).max(100),
          args: z.array(z.string()).max(32),
        })
        .optional(),
      /** Records the kind validates and hands the model beside the text, e.g. a draft. */
      attachments: z.array(agentAttachmentInputSchema).max(4).optional(),
    })
  )
  .output(startedRunSchema);

/** Carries on a run that ended without an answer, from where it stopped. */
export const continueAgentRunContract = oc
  .errors(runErrors)
  .input(sessionInputSchema.extend({ requestId: requestIdSchema }))
  .output(startedRunSchema);

export const agentEventBatchSchema = z.object({
  events: z.array(motokoEventSchema),
  /** Resume after this batch; absent while the conversation is empty. */
  cursor: z.string().optional(),
});

/**
 * The conversation as `@chia1104/motoko-wire` folds it: one batch with everything up to now,
 * then live events until the caller hangs up. With `from`, only what came after that cursor.
 */
export const followAgentEventsContract = oc
  .errors({ ...sessionErrors, BAD_REQUEST: {} })
  .input(sessionInputSchema.extend({ from: z.string().max(300).optional() }))
  .output(asyncIteratorObject(agentEventBatchSchema));

export const abortAgentContract = oc
  .errors(sessionErrors)
  .input(sessionInputSchema)
  .output(z.object({ sessionId: z.string() }));

export const approveAgentToolContract = oc
  .errors(runErrors)
  .input(
    sessionInputSchema.extend({
      toolCallId: z.string(),
      approved: z.boolean(),
      comment: z.string().max(1000).optional(),
    })
  )
  .output(z.object({ toolCallId: z.string(), approved: z.boolean() }));

/** Asks for the older part of the conversation to be summarised; `events` shows it happen. */
export const compactAgentSessionContract = oc
  .errors({ ...sessionErrors, CONFLICT: {}, ...quotaExceededError })
  .input(
    sessionInputSchema.extend({
      customInstructions: z.string().max(2000).optional(),
    })
  )
  .output(z.object({ sessionId: z.string() }));

/** Rewinds in place to before `messageId`, a message the caller sent. */
export const rewindAgentSessionContract = oc
  .errors({ ...sessionErrors, BAD_REQUEST: {}, CONFLICT: {} })
  .input(sessionInputSchema.extend({ messageId: z.string() }))
  .output(agentSessionDetailSchema);

/**
 * Copies into a new session: the whole conversation, or up to `messageId`, which is before a
 * message the caller sent and through a reply. Kind state is copied as it stands now.
 */
export const forkAgentSessionContract = oc
  .errors({ ...sessionErrors, CONFLICT: {} })
  .input(
    sessionInputSchema.extend({
      messageId: z.string().optional(),
      title: z.string().max(200).optional(),
    })
  )
  .output(agentSessionDetailSchema);

export const listAgentModelsContract = oc
  .errors({ UNAUTHORIZED: {}, FORBIDDEN: {} })
  .input(z.object({ kind: z.string().min(1) }))
  .output(z.array(agentModelInfoSchema));

/** Tools and slash commands, so the dashboard need not hard-code either list. */
export const listAgentCapabilitiesContract = oc
  .errors({ UNAUTHORIZED: {}, FORBIDDEN: {} })
  .input(z.object({ kind: z.string().min(1) }))
  .output(
    z.object({
      tools: z.array(
        z.object({
          name: z.string(),
          label: z.string(),
          tier: toolTierSchema,
          description: z.string(),
        })
      ),
      commands: z.array(
        z.object({
          name: z.string(),
          description: z.string(),
          argumentHint: z.string().optional(),
        })
      ),
      skills: z.array(z.object({ name: z.string(), description: z.string() })),
    })
  );

export type AgentModelInfo = z.infer<typeof agentModelInfoSchema>;
export type AgentSessionDetail = z.infer<typeof agentSessionDetailSchema>;
export type AgentSessionSummary = z.infer<typeof agentSessionSummarySchema>;
export type AgentEventBatch = z.infer<typeof agentEventBatchSchema>;
export type AgentDraftPayload = z.infer<typeof feedDraftSchema>;

export const agentContract = {
  sessions: {
    list: listAgentSessionsContract,
    create: createAgentSessionContract,
    get: getAgentSessionContract,
    delete: deleteAgentSessionContract,
    "settings:update": updateAgentSessionSettingsContract,
    submit: submitAgentMessageContract,
    continue: continueAgentRunContract,
    events: followAgentEventsContract,
    abort: abortAgentContract,
    approve: approveAgentToolContract,
    compact: compactAgentSessionContract,
    rewind: rewindAgentSessionContract,
    fork: forkAgentSessionContract,
  },
  models: {
    list: listAgentModelsContract,
  },
  capabilities: {
    list: listAgentCapabilitiesContract,
  },
  usage: {
    me: getAgentUsageContract,
  },
  admin: agentAdminContract,
};
