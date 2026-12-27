import type {
  AgentDefinition,
  MotokoSession,
  ToolContext,
} from "@chia1104/motoko-core";
import {
  createDurableRuntime,
  memorySessionStore,
} from "@chia1104/motoko-durable";
import type { DurableRuntimeOptions } from "@chia1104/motoko-durable";
import type { MotokoEvent } from "@chia1104/motoko-wire";
import type { Models } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { onTestFinished } from "vitest";

/** What a tool's `execute` gets for one call, for a test that calls it without a session. */
export const toolContext = <Ports>(
  ports: Ports,
  signal: AbortSignal = new AbortController().signal
): ToolContext<Ports> => ({
  ports,
  signal,
  scope: { kind: "test", name: "session-1" },
  sessionId: "session-1",
  toolCallId: "1:call",
  requestId: "request-1",
  state: {
    get: (state) => Promise.resolve(state.initial),
    update: () => undefined,
  },
  output: () => undefined,
  update: () => Promise.resolve(),
});

/** What a runtime needs besides the agent and its ports: a scripted model and a store in memory. */
export const scriptedRuntimeOptions = () => {
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "test-model" }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  return {
    faux,
    options: {
      store: memorySessionStore(),
      models,
      defaultModel: { provider: "faux", modelId: "test-model" },
      retry: { maxRetries: 0 },
    },
  };
};

/** One session of `agent` on a scripted model, stepped in this process. */
export const startAgentSession = async <Ports>(
  agent: AgentDefinition<Ports>,
  ports: Ports,
  overrides: Partial<
    Pick<DurableRuntimeOptions<Ports>, "autoApprove" | "maxRunMs">
  > & {
    /** Wraps the scripted models, as the host wraps the real ones. */
    wrapModels?: (models: Models) => Models;
  } = {}
) => {
  const { wrapModels, ...runtimeOptions } = overrides;
  const { faux, options } = scriptedRuntimeOptions();
  const runtime = createDurableRuntime<Ports>({
    ...options,
    models: wrapModels?.(options.models) ?? options.models,
    agents: [agent],
    ports,
    ...runtimeOptions,
  });
  onTestFinished(() => runtime.close());
  const instance = runtime.get(agent, "session-1");
  const { id } = await instance.createSession();
  return { faux, instance, session: instance.session(id) };
};

/** The session's events so far, up to its newest commit. */
export const sessionEvents = async (
  session: MotokoSession
): Promise<MotokoEvent[]> => {
  const events: MotokoEvent[] = [];
  for await (const { event } of session.events({ live: false })) {
    events.push(event);
  }
  return events;
};
