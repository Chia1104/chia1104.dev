import type {
  AgentKindCaller,
  AgentKindCapabilities,
} from "@chia/agent-host/kind";
import type { AgentAttachmentInput } from "@chia/agent-runtime/attachment";
import type { ThinkingLevel } from "@chia/agent-runtime/types";
import type { CallerTier } from "@chia/auth/tier";
import { agentKindFloor } from "@chia/auth/tier";
import {
  getAgentKindConfig,
  listAgentKindConfigs,
} from "@chia/db/repos/agent/config";
import { toORPCError } from "@chia/service-kit/adapters/orpc";
import type { ServiceContext } from "@chia/service-kit/context";
import { AppError, AppErrorCode } from "@chia/service-kit/errors";
import type { WorkflowControlClient } from "@chia/workflow-control/client";

import type { BaseOSContext } from "../shared/context";

import type * as agentContracts from "./agent.contract";
import type { AgentFactory } from "./agent.factory";

/**
 * The oRPC package owns a session's row and what a caller may do with it; Motoko owns the
 * conversation. The host supplies a typed factory with kind definitions and bindings.
 */

/**
 * Extends the resolved {@link Caller}: which tier a kind admits is the kind's registered
 * `minTier`. By the time a service sees this the guard has already enforced that floor.
 */
export interface AgentServiceContext extends ServiceContext {
  workflow: WorkflowControlClient;
}

export interface AgentServiceCaller extends AgentKindCaller {
  /** Session user who owns every session this call may touch. Always present: every kind requires a session-bearing tier. */
  userId: string;
  context: AgentServiceContext;
}

/**
 * Mirrors `agentModelRefSchema` structurally so this package has no provider-SDK dependency.
 */
export interface AgentModelRef {
  providerId: string;
  modelId: string;
}

/** Session-scoped calls reject with `NOT_FOUND` for a session that is not the caller's. */
export interface AgentKindService {
  listSessions(
    caller: AgentServiceCaller,
    input: { limit?: number } | undefined
  ): Promise<{
    items: agentContracts.AgentSessionSummary[];
    nextCursor: string | number | null;
  }>;

  createSession(
    caller: AgentServiceCaller,
    input: {
      title?: string;
      model?: AgentModelRef;
      thinkingLevel?: ThinkingLevel;
      autoApprove?: string[];
    }
  ): Promise<agentContracts.AgentSessionDetail>;

  getSession(
    caller: AgentServiceCaller,
    input: { sessionId: string }
  ): Promise<agentContracts.AgentSessionDetail>;

  deleteSession(
    caller: AgentServiceCaller,
    input: { sessionId: string }
  ): Promise<void>;

  updateSettings(
    caller: AgentServiceCaller,
    input: {
      sessionId: string;
      title?: string;
      /** `null` unpins the session so it follows the kind default again. */
      model?: AgentModelRef | null;
      thinkingLevel?: ThinkingLevel;
      autoApprove?: string[];
    }
  ): Promise<agentContracts.AgentSessionDetail>;

  /**
   * Admits a message and starts its run; the answer arrives through {@link AgentKindService.events}.
   * `CONFLICT` while a run is going or waits for the operator.
   */
  submit(
    caller: AgentServiceCaller,
    input: {
      sessionId: string;
      requestId: string;
      text: string;
      command?: { name: string; args: string[] };
      attachments?: AgentAttachmentInput[];
    }
  ): Promise<{ submissionId: string }>;

  /** Carries on a run that ended without an answer, from where it stopped. */
  continue(
    caller: AgentServiceCaller,
    input: { sessionId: string; requestId: string }
  ): Promise<{ submissionId: string }>;

  /**
   * The conversation from `from`, or from its start, then live until `signal` aborts. The first
   * batch is everything up to now.
   */
  events(
    caller: AgentServiceCaller,
    input: { sessionId: string; from?: string },
    signal?: AbortSignal
  ): AsyncGenerator<agentContracts.AgentEventBatch, void, void>;

  /** Decides a waiting call; its run goes on once every call it waits for is decided. */
  approve(
    caller: AgentServiceCaller,
    input: {
      sessionId: string;
      toolCallId: string;
      approved: boolean;
      comment?: string;
    }
  ): Promise<void>;

  /** Stops the run going on, or the one that waits for the operator. */
  abort(
    caller: AgentServiceCaller,
    input: { sessionId: string }
  ): Promise<void>;

  /** Asks for a compaction; the events show it start and end. `CONFLICT` as in `submit`. */
  compact(
    caller: AgentServiceCaller,
    input: { sessionId: string; customInstructions?: string }
  ): Promise<void>;

  /**
   * Rewinds in place to before a user message, which leaves the conversation with what followed
   * it. `CONFLICT` while a run is going or waits for the operator, here and in {@link fork}.
   */
  rewind(
    caller: AgentServiceCaller,
    input: { sessionId: string; messageId: string }
  ): Promise<agentContracts.AgentSessionDetail>;

  /**
   * Copies the conversation into a new session, whole or up to `messageId`: before a user
   * message, or through a reply. Kind state is copied as it stands now.
   */
  fork(
    caller: AgentServiceCaller,
    input: { sessionId: string; messageId?: string; title?: string }
  ): Promise<agentContracts.AgentSessionDetail>;

  /**
   * Returns a human-readable reason when the pair is unusable for this caller, or `null` when
   * it is fine. A return value rather than a throw: the caller is middleware that turns this
   * into `BAD_REQUEST`, and the reason has to come from the kind's own policy.
   */
  validateModel(
    caller: AgentServiceCaller,
    ref: AgentModelRef
  ): Promise<string | null>;

  /**
   * Takes the caller because `requiresApiKey` depends on which keys they have registered.
   * The catalogue itself is caller-independent.
   */
  listModels(caller: AgentServiceCaller): Promise<
    {
      providerId: string;
      modelId: string;
      name: string;
      contextWindow: number;
      supportsReasoning: boolean;
      supportsImageInput: boolean;
      requiresApiKey: boolean;
    }[]
  >;

  listCapabilities(): Promise<AgentKindCapabilities>;
}

/** The request's factory, or `SERVICE_UNAVAILABLE` when this process has no agent host. */
export const requireAgentFactory = (context: BaseOSContext): AgentFactory => {
  if (!context.agentFactory) {
    throw toORPCError(
      new AppError(AppErrorCode.ServiceUnavailable, {
        message: "Agents are not available in this process.",
      })
    );
  }
  return context.agentFactory;
};

/** The definition's floor for `kind`, or `SERVICE_UNAVAILABLE` when the factory has none. */
const requireAgentKindCodeFloor = (
  context: BaseOSContext,
  kind: string
): CallerTier => {
  const minTier = requireAgentFactory(context).minTierOf(kind);
  if (minTier === undefined) {
    throw toORPCError(
      new AppError(AppErrorCode.ServiceUnavailable, {
        message: `Agent kind "${kind}" is not available in this process.`,
      })
    );
  }
  return minTier;
};

/**
 * The tier `kind` admits: the definition's floor raised by the operator's override. Read
 * before the definition is loaded, so a refused caller never pays for the import.
 */
export const resolveAgentKindFloor = async (
  context: BaseOSContext,
  kind: string
): Promise<CallerTier> => {
  const code = requireAgentKindCodeFloor(context, kind);
  const row = await getAgentKindConfig(context.db, kind);
  return agentKindFloor(code, row?.minTier);
};

/** Every hosted kind's admitted tier in one read, for requests that name no kind. */
export const resolveAgentKindFloors = async (
  context: BaseOSContext
): Promise<Map<string, CallerTier>> => {
  const rows = await listAgentKindConfigs(context.db);
  return new Map(
    availableAgentKinds(context).map((kind) => [
      kind,
      agentKindFloor(
        requireAgentKindCodeFloor(context, kind),
        rows.find((row) => row.kind === kind)?.minTier
      ),
    ])
  );
};

/** A freshly composed service for `kind`, or `SERVICE_UNAVAILABLE` when the factory has none. */
export const requireAgentKind = async (
  context: BaseOSContext,
  kind: string
): Promise<AgentKindService> => {
  const service = await requireAgentFactory(context).create(kind);
  if (!service) {
    throw toORPCError(
      new AppError(AppErrorCode.ServiceUnavailable, {
        message: `Agent kind "${kind}" is not available in this process.`,
      })
    );
  }
  return service;
};

export const availableAgentKinds = (context: BaseOSContext): string[] => [
  ...(context.agentFactory?.kinds ?? []),
];
