import {
  ApprovalNotPendingError,
  InvalidRequestError,
  SessionBusyError,
  SessionNotFoundError,
  SessionUnsettledError,
} from "@chia1104/motoko-core";
import type { MotokoSession } from "@chia1104/motoko-core";
import { createDurableRuntime } from "@chia1104/motoko-durable";
import type { MotokoEvent } from "@chia1104/motoko-wire";

import type { AgentKindDefinition } from "@chia/agent-host/kind";
import { conversationRef } from "@chia/agent-host/runtime";
import type { AgentSession } from "@chia/db/schema";
import { AppError, AppErrorCode } from "@chia/service-kit/errors";
import type { AgentSessionStart } from "@chia/workflow-control/agent-schema";

import type { AgentServiceHost } from "./agent.factory";
import type { AgentServiceCaller } from "./agent.service";

const noRunsHere = () =>
  Promise.reject(new Error("Runs go through the workflow service."));

/**
 * Motoko for one request. This process admits and reads; whatever gives a session work has the
 * workflow service drive it, with the keys this request carries.
 */
export const openRuntime = async (
  definition: AgentKindDefinition<unknown, object>,
  host: AgentServiceHost,
  caller: AgentServiceCaller,
  work: Omit<AgentSessionStart, "credentials">
) =>
  createDurableRuntime({
    ...(await host.openConversations()),
    agents: [definition.agent],
    modelsFor: noRunsHere,
    portsFor: noRunsHere,
    start: async () => {
      await caller.context.workflow.startAgentSession({
        ...work,
        credentials: host.readCredentials(caller.context.headers),
      });
    },
  });

export type AgentRuntime = Awaited<ReturnType<typeof openRuntime>>;

/** The instance that holds the session's conversation, and the conversation. */
export const conversationOf = (runtime: AgentRuntime, row: AgentSession) => {
  const { scope, sessionId } = conversationRef(row);
  const instance = runtime.get(scope.kind, scope.name);
  return { instance, conversation: instance.session(sessionId) };
};

/** Every committed event of the conversation. */
export const readEvents = async (
  conversation: MotokoSession
): Promise<MotokoEvent[]> => {
  const events: MotokoEvent[] = [];
  for await (const { event } of conversation.events({ live: false })) {
    events.push(event);
  }
  return events;
};

export const conversationBusy = (cause?: Error) =>
  new AppError(AppErrorCode.Conflict, {
    message:
      "A turn is still running or waits for your decision. Finish or stop it first.",
    cause,
  });

/** Rethrows what Motoko refuses as the caller's error it is. */
export const withConversationErrors = async <T>(
  run: () => Promise<T>
): Promise<T> => {
  try {
    return await run();
  } catch (cause) {
    if (
      cause instanceof SessionBusyError ||
      cause instanceof SessionUnsettledError
    ) {
      throw conversationBusy(cause);
    }
    if (
      cause instanceof ApprovalNotPendingError ||
      cause instanceof SessionNotFoundError
    ) {
      throw new AppError(AppErrorCode.NotFound, {
        message: cause.message,
        cause,
      });
    }
    if (cause instanceof InvalidRequestError) {
      throw new AppError(AppErrorCode.BadRequest, {
        message: cause.message,
        cause,
      });
    }
    throw cause;
  }
};
