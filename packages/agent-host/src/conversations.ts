import type { AgentDefinition } from "@chia1104/motoko-core";
import { createDurableRuntime } from "@chia1104/motoko-durable";
import type { LiveChannel, SessionStore } from "@chia1104/motoko-durable";
import { createPostgresSessionStore } from "@chia1104/motoko-store-postgres/durable";
import type { MotokoEvent } from "@chia1104/motoko-wire";

import { createPostgresLiveChannel } from "@chia/agent-runtime/live-channel";
import { connectDatabase, resolveDatabaseUrl } from "@chia/db/client";
import type { AgentSession } from "@chia/db/schema";

import { conversationRef } from "./runtime";

interface AgentConversations {
  store: SessionStore;
  live: LiveChannel;
}

let opened: Promise<AgentConversations> | undefined;

/** Its connection would otherwise keep a process that was told to stop from ending. */
const untilShutdown = (): AbortSignal => {
  const controller = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => controller.abort());
  }
  return controller.signal;
};

/**
 * Where conversations are kept and how the processes that serve them hear each other. One per
 * process, listening from the first use until shutdown.
 */
export const openAgentConversations = (): Promise<AgentConversations> =>
  (opened ??= connectDatabase().then((db) => {
    const live = createPostgresLiveChannel(db.$client);
    live.listen(resolveDatabaseUrl(), untilShutdown());
    return { store: createPostgresSessionStore(db.$client), live };
  }));

/**
 * Every committed event of a session, each at a cursor that names the conversation too: a rewind
 * replaces the conversation, and a cursor from before it must match nothing.
 */
export const readConversation = async (
  agent: AgentDefinition,
  row: AgentSession
): Promise<{ cursor: string; event: MotokoEvent }[]> => {
  const unused = () => Promise.reject(new Error("This runtime only reads."));
  const runtime = createDurableRuntime({
    ...(await openAgentConversations()),
    agents: [agent],
    modelsFor: unused,
    portsFor: unused,
    start: unused,
  });
  const { scope, sessionId } = conversationRef(row);
  const items: { cursor: string; event: MotokoEvent }[] = [];
  const events = runtime
    .get(scope.kind, scope.name)
    .session(sessionId)
    .events({ live: false });
  for await (const { cursor, event } of events) {
    items.push({ cursor: `${sessionId}/${cursor}`, event });
  }
  await runtime.close();
  return items;
};
