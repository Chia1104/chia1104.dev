import type { AgentDefinition } from "@chia1104/motoko-core";
import { createDurableRuntime } from "@chia1104/motoko-durable";
import type {
  DurableRuntime,
  DurableRuntimeOptions,
  SessionRef,
} from "@chia1104/motoko-durable";

import {
  accessOf,
  createAgentModels,
  UnknownAgentModelError,
} from "@chia/agent-runtime/models";
import type {
  AgentCredentials,
  AgentModelRef,
  AgentModels,
} from "@chia/agent-runtime/models";
import { limitToolCalls } from "@chia/agent-runtime/tools";
import type { AgentRunPorts } from "@chia/agent-runtime/tools";
import type { AgentSession } from "@chia/db/schema";

import type { AgentKindDefinition } from "./kind";

/** What bounds one run of a kind. */
export interface AgentRunLimits {
  /** The model is told to answer once it made this many calls. */
  readonly maxToolCalls: number;
  /** Ends a run that goes on regardless. */
  readonly maxTurns: number;
  /** Time in model requests and tool calls, summed. */
  readonly maxRunMs: number;
}

/** Everything a runtime takes but what the kind fills in. */
export type AgentRuntimeOptions = Omit<
  DurableRuntimeOptions<never>,
  "agents" | "ports" | "portsFor" | "models" | "modelsFor" | "maxRunMs"
> &
  Required<Pick<DurableRuntimeOptions<never>, "models">>;

/** The runtime one run's steps go through, with the kind's agent and ports in it. */
export const runtimeOpener =
  <Ports extends AgentRunPorts>(run: {
    agent: AgentDefinition<Ports>;
    ports: Ports;
    limits: AgentRunLimits;
  }) =>
  (options: AgentRuntimeOptions): DurableRuntime =>
    createDurableRuntime<Ports>({
      ...options,
      agents: [run.agent],
      ports: {
        ...run.ports,
        admitCall: limitToolCalls(run.limits.maxToolCalls),
      },
      maxRunMs: () => run.limits.maxRunMs,
    });

/**
 * The models these keys may run under the kind's policy; any other is as good as missing. Asked
 * again at every request, because a driver may carry other keys than the message that chose the
 * model, and the gateway falls back to the house's.
 */
export const admittedModels = (
  definition: Pick<AgentKindDefinition<unknown, object>, "models">,
  credentials: AgentCredentials,
  house: AgentModelRef
): AgentModels => {
  const models = createAgentModels(credentials);
  const getModel = models.getModel.bind(models);
  const admits = (ref: AgentModelRef): boolean => {
    try {
      definition.models.assert(ref, accessOf(credentials), house);
      return true;
    } catch (error) {
      if (error instanceof UnknownAgentModelError) return false;
      throw error;
    }
  };
  models.getModel = (providerId, modelId) =>
    admits({ providerId, modelId }) ? getModel(providerId, modelId) : undefined;
  return models;
};

/** Where Motoko keeps the session's conversation. */
export const conversationRef = (
  row: Pick<AgentSession, "kind" | "instance" | "conversationId">
): SessionRef => ({
  scope: { kind: row.kind, name: row.instance },
  sessionId: row.conversationId,
});
