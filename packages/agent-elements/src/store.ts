import { applyEvent, emptySessionView } from "@chia1104/motoko-wire";
import type { MotokoEvent, MotokoSessionView } from "@chia1104/motoko-wire";
import { ORPCError } from "@orpc/client";
import { Throttler } from "@tanstack/react-pacer";
import type { QueryClient } from "@tanstack/react-query";
import * as z from "zod";
import { createStore } from "zustand/vanilla";

import type { AgentAttachmentInput } from "@chia/agent-runtime/attachment";
import { agentQuotaExceededSchema } from "@chia/services/agent/agent.schema";
import { delay } from "@chia/utils/delay";
import { messageOf } from "@chia/utils/error-helper";
import { createQueryInvalidator } from "@chia/utils/query-client";

import { attachmentInputOf, attachmentKeyOf } from "./attachment.ts";
import type { AgentLabels } from "./labels.ts";
import { fill, mergeLabels } from "./labels.ts";
import { agentQueryKeys } from "./queries.ts";
import { formatSlashCommand } from "./slash-command.ts";
import { consumeStream } from "./stream.ts";
import { formatMessageTime } from "./time.ts";
import type {
  AgentEventBatch,
  AgentModel,
  AgentModelRef,
  AgentSessionClient,
  AgentSessionDetail,
} from "./types.ts";

export const AgentConnection = {
  /** The conversation has not arrived yet. */
  Hydrating: "hydrating",
  /** Followed live; a stream that drops is resumed without leaving this state. */
  Live: "live",
  /** Given up on; the next message or a reload follows it again. */
  Lost: "lost",
} as const;

export type AgentConnection =
  (typeof AgentConnection)[keyof typeof AgentConnection];

export interface ComposerSeed {
  id: number;
  text: string;
}

/**
 * The conversation, folded from the server's events for as long as the session is mounted.
 * Server-owned detail, models and settings live in the query cache (`./queries.ts`); the store
 * refreshes them there.
 */
export interface AgentSessionState {
  sessionId: string;
  kind: string | undefined;
  /** Host-supplied catalog for the mounted locale. */
  labels: AgentLabels;
  view: MotokoSessionView;
  connection: AgentConnection;
  /** What is being sent, shown until the conversation has it as a `user` event. */
  pendingPrompt: string | null;
  /**
   * Event, not state: `id` grows with every hand-off so the composer remounts via `key`.
   * The same text handed over twice starts twice.
   */
  composerSeed: ComposerSeed | null;
  /** Transport or request failure. A run that failed is a notice in the conversation. */
  failure: string | null;
  /** The operator is scrolling back through the transcript; the composer may collapse. */
  composerCompact: boolean;
}

export interface PromptOptions {
  attachments?: readonly AgentAttachmentInput[];
}

export interface AgentSessionActions {
  /** Follows the conversation from its start; again after a rewind replaced it. */
  hydrate: () => void;
  seedComposer: (text: string) => void;
  /** Rejects when the request fails; the answer, or why there is none, lands in `view`. */
  prompt: (text: string, options?: PromptOptions) => Promise<void>;
  command: (name: string, args: string[], text?: string) => Promise<void>;
  approve: (
    toolCallId: string,
    approved: boolean,
    comment?: string
  ) => Promise<void>;
  /** Carries on a run that ended without an answer. */
  resume: () => Promise<void>;
  setLabels: (labels: Partial<AgentLabels> | undefined) => void;
  /** Surfaces a failure from outside the stream (a mutation) in the same place. */
  reportFailure: (message: string) => void;
  dismissFailure: () => void;
  setComposerCompact: (compact: boolean) => void;
  /** Stops following. The store is unusable afterwards. */
  dispose: () => void;
}

export type AgentSessionStore = AgentSessionState & AgentSessionActions;

export type AgentToolEvent = Extract<
  MotokoEvent,
  { type: "tool:start" | "tool:end" }
>;

export interface AgentSessionCallbacks {
  /**
   * A tool call began or settled. Lets the host show what the agent is doing to a record it has
   * on screen; a call already in flight when the session is mounted is reported as started.
   */
  onToolEvent?: (event: AgentToolEvent) => void;
  /** A run ended while the session was mounted; again once its title had time to land. */
  onTurnEnd?: () => void;
}

export interface AgentSessionStoreOptions extends AgentSessionCallbacks {
  client: AgentSessionClient;
  queryClient: QueryClient;
  sessionId: string;
  kind?: string;
  labels?: Partial<AgentLabels>;
  /** What the host has on screen, read as each prompt or command is sent. */
  context?: AgentContextSource;
}

export interface AgentContextSource {
  attached: () => readonly AgentAttachmentInput[];
  /** The server accepted a prompt that carried `attached()`. */
  sent: () => void;
}

/** Host context first, then the call's own; a record named twice goes once. */
const attachmentsOf = (
  context: readonly AgentAttachmentInput[],
  own: readonly AgentAttachmentInput[] | undefined
): AgentAttachmentInput[] | undefined => {
  const seen = new Set<string>();
  const merged: AgentAttachmentInput[] = [];
  for (const item of [...context, ...(own ?? [])]) {
    const key = attachmentKeyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(attachmentInputOf(item));
  }
  return merged.length > 0 ? merged : undefined;
};

/** Shortest gap between view commits while deltas stream (~two frames). */
export const VIEW_FLUSH_MS = 32;

/** Set by the service on failures it reported, so a user can quote them. */
const failureReferenceData = z.object({ requestId: z.string() });

/**
 * Refusals the agent contract declares get the catalog's sentence; the server's message for
 * them is a code, not something to show. Anything else keeps its own message, with the
 * request reference when the service attached one.
 */
export const failureOf = (cause: unknown, labels: AgentLabels): string => {
  if (cause instanceof ORPCError) {
    switch (cause.code) {
      case "QUOTA_EXCEEDED": {
        const data = agentQuotaExceededSchema.safeParse(cause.data);
        return fill(labels.quotaExceeded, {
          resetAt: data.success
            ? formatMessageTime(Date.parse(data.data.resetAt))
            : "",
        });
      }
      case "TOO_MANY_REQUESTS":
        return labels.tooManyTurns;
      case "UNPROCESSABLE_CONTENT":
        return labels.messageRefused;
      case "UNAUTHORIZED":
        return labels.signedOut;
    }
    const reference = failureReferenceData.safeParse(cause.data);
    if (reference.success) {
      return fill(labels.failureReference, {
        message: cause.message,
        requestId: reference.data.requestId,
      });
    }
  }
  return messageOf(cause);
};

const MAX_RECONNECTS = 6;
/** A stream that held this long was a good one; its end starts the count over. */
const STABLE_STREAM_MS = 10_000;
/** A title is made beside the first run and may land just after it. */
const TITLE_GRACE_MS = 3_000;

/** Nothing changes until a reload: the session is gone, or it is not the caller's any more. */
const isRefusal = (cause: unknown): boolean =>
  cause instanceof ORPCError &&
  ["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND"].includes(cause.code);

const isStreamed = (event: MotokoEvent): boolean =>
  event.type === "assistant:delta" || event.type === "tool:update";

export const createAgentSessionStore = ({
  client,
  context,
  kind,
  labels,
  onToolEvent,
  onTurnEnd,
  queryClient,
  sessionId,
}: AgentSessionStoreOptions) => {
  let following: AbortController | undefined;

  return createStore<AgentSessionStore>()((set, get) => {
    const scoped = { sessionId, kind };
    const detailKey = agentQueryKeys.session(scoped);
    const detail = createQueryInvalidator(queryClient, detailKey);

    /**
     * Folds batches and hands the view on at most once per interval while text streams: one
     * network chunk decodes into a burst of deltas, and every `set` is a synchronous React
     * render, which at that rate trips React's update-depth guard. Anything else commits at once.
     */
    const createFold = (signal: AbortSignal) => {
      let folded: MotokoSessionView | undefined;
      let sentArrived = false;
      const commit = () => {
        if (!folded || signal.aborted) return;
        const arrived = sentArrived;
        sentArrived = false;
        set((state) => ({
          view: folded,
          pendingPrompt: arrived ? null : state.pendingPrompt,
        }));
      };
      const throttled = new Throttler(commit, { wait: VIEW_FLUSH_MS });
      return (
        events: readonly MotokoEvent[],
        startOver: boolean
      ): MotokoSessionView => {
        let view = (!startOver && folded) || emptySessionView();
        for (const event of events) {
          view = applyEvent(view, event);
          if (event.type === "user") sentArrived = true;
        }
        folded = view;
        if (events.length > 0 && events.every(isStreamed)) {
          throttled.maybeExecute();
        } else {
          throttled.cancel();
          commit();
        }
        return view;
      };
    };

    /** The calls a view shows in flight, for a host that was not there when they started. */
    const reportRunningTools = (view: MotokoSessionView) => {
      for (const item of view.items) {
        if (item.kind !== "tool" || item.status !== "running") continue;
        const { args, label, tier, toolCallId, toolName } = item;
        onToolEvent?.({
          type: "tool:start",
          toolCallId,
          toolName,
          label,
          tier,
          args,
        });
      }
    };

    const onRunEnd = (signal: AbortSignal) => {
      detail.request();
      onTurnEnd?.();
      const titled =
        queryClient.getQueryData<AgentSessionDetail>(detailKey)?.session.title;
      if (titled) return;
      void delay(TITLE_GRACE_MS).then(() => {
        if (signal.aborted) return;
        detail.request();
        onTurnEnd?.();
      });
    };

    const onLiveEvent = (
      event: MotokoEvent,
      view: MotokoSessionView,
      signal: AbortSignal
    ) => {
      switch (event.type) {
        case "tool:start":
          onToolEvent?.(event);
          return;
        case "tool:end": {
          onToolEvent?.(event);
          // What a call changed beyond the conversation (a draft, …) rides on the detail.
          const call = view.items.find(
            (item) =>
              item.kind === "tool" && item.toolCallId === event.toolCallId
          );
          if (call?.kind === "tool" && call.tier !== "read") detail.request();
          return;
        }
        case "session:compacted":
          detail.request();
          return;
        case "compaction:end":
          if (event.error !== undefined) {
            set({ failure: get().labels.compactFailed });
          }
          return;
        case "run:end":
          onRunEnd(signal);
          return;
        default:
      }
    };

    const follow = async (signal: AbortSignal) => {
      const fold = createFold(signal);
      let cursor: string | undefined;
      let failures = 0;

      /** One connection's batches: the first is everything up to now, unless it resumes. */
      const createReceiver = () => {
        let startsOver = cursor === undefined;
        return (batch: AgentEventBatch) => {
          if (signal.aborted) return;
          const replayed =
            startsOver || batch.events[0]?.type === "stream:reset";
          const view = fold(batch.events, startsOver);
          startsOver = false;
          cursor = batch.cursor ?? cursor;
          if (get().connection !== AgentConnection.Live) {
            set({ connection: AgentConnection.Live });
          }
          if (replayed) reportRunningTools(view);
          else {
            for (const event of batch.events) onLiveEvent(event, view, signal);
          }
        };
      };

      while (!signal.aborted) {
        const openedAt = Date.now();
        try {
          const batches = await client.sessions.events(
            { ...scoped, from: cursor },
            { signal }
          );
          await consumeStream(batches, createReceiver(), signal);
        } catch (cause) {
          if (signal.aborted) return;
          if (isRefusal(cause)) {
            set({
              connection: AgentConnection.Lost,
              failure: failureOf(cause, get().labels),
            });
            return;
          }
        }
        failures = Date.now() - openedAt > STABLE_STREAM_MS ? 1 : failures + 1;
        if (failures > MAX_RECONNECTS) {
          if (signal.aborted) return;
          set({
            connection: AgentConnection.Lost,
            failure: get().labels.connectionLost,
          });
          return;
        }
        await delay(Math.min(500 * 2 ** (failures - 1), 10_000));
      }
    };

    const hydrate = () => {
      following?.abort();
      following = new AbortController();
      set({ connection: AgentConnection.Hydrating, pendingPrompt: null });
      void follow(following.signal);
    };

    /** Runs a request; a failure lands in `failure` and is the caller's to handle too. */
    const request = async <T>(run: () => Promise<T>): Promise<T> => {
      set({ failure: null });
      try {
        const result = await run();
        // The answer comes through the events, so a store that gave up on them starts again.
        if (get().connection === AgentConnection.Lost) hydrate();
        return result;
      } catch (cause) {
        set({ pendingPrompt: null, failure: failureOf(cause, get().labels) });
        throw cause;
      }
    };

    const send = async (
      message: { text: string; command?: { name: string; args: string[] } },
      attachments?: readonly AgentAttachmentInput[]
    ) => {
      set({ pendingPrompt: message.text });
      await request(() =>
        client.sessions.submit({
          ...scoped,
          ...message,
          requestId: crypto.randomUUID(),
          attachments: attachmentsOf(context?.attached() ?? [], attachments),
        })
      );
      context?.sent();
    };

    return {
      sessionId,
      kind,
      labels: mergeLabels(labels),
      view: emptySessionView(),
      connection: AgentConnection.Hydrating,
      pendingPrompt: null,
      composerSeed: null,
      failure: null,
      composerCompact: false,

      hydrate,

      seedComposer: (text) =>
        set((state) => ({
          composerSeed: { id: (state.composerSeed?.id ?? 0) + 1, text },
        })),

      prompt: (text, options) => send({ text }, options?.attachments),

      command: (name, args, displayText) =>
        send({
          text: displayText ?? formatSlashCommand(name, args),
          command: { name, args },
        }),

      approve: async (toolCallId, approved, comment) => {
        await request(() =>
          client.sessions.approve({ ...scoped, toolCallId, approved, comment })
        );
      },

      resume: async () => {
        await request(() =>
          client.sessions.continue({
            ...scoped,
            requestId: crypto.randomUUID(),
          })
        );
      },

      setLabels: (next) => set({ labels: mergeLabels(next) }),

      reportFailure: (message) => set({ failure: message }),

      dismissFailure: () => set({ failure: null }),
      setComposerCompact: (compact) => {
        if (get().composerCompact !== compact)
          set({ composerCompact: compact });
      },

      dispose: () => {
        following?.abort();
        detail.dispose();
      },
    };
  });
};

export type AgentSessionStoreApi = ReturnType<typeof createAgentSessionStore>;

export const AgentStatus = {
  AwaitingApproval: "awaiting_approval",
  Error: "error",
  Idle: "idle",
  Running: "running",
} as const;

export type AgentStatus = (typeof AgentStatus)[keyof typeof AgentStatus];

/** True while a run is going, wherever it was started, or a message is on its way to start one. */
export const isBusy = (
  state: Pick<AgentSessionState, "view" | "pendingPrompt">
): boolean => state.view.status === "running" || state.pendingPrompt !== null;

export const statusOf = (state: AgentSessionState): AgentStatus => {
  if (isBusy(state)) return AgentStatus.Running;
  if (state.view.status === "awaiting_approval") {
    return AgentStatus.AwaitingApproval;
  }
  const newest = state.view.items.at(-1);
  return newest?.kind === "notice" && newest.reason !== "aborted"
    ? AgentStatus.Error
    : AgentStatus.Idle;
};

export const canPrompt = (state: AgentSessionState): boolean =>
  state.connection !== AgentConnection.Hydrating &&
  state.view.status === "idle" &&
  state.pendingPrompt === null;

export const findAgentModel = (
  models: readonly AgentModel[] | undefined,
  ref: AgentModelRef | undefined
): AgentModel | undefined =>
  models?.find(
    (model) =>
      model.providerId === ref?.providerId && model.modelId === ref.modelId
  );

/**
 * Whether the next turn would be refused as `model_unavailable`: the session pins a model the
 * caller's keys no longer reach or the catalogue no longer carries. Unknown, so false, until
 * both the detail and the model list have loaded.
 */
export const pinnedModelUnavailable = (
  settings: AgentSessionDetail["settings"] | undefined,
  models: readonly AgentModel[] | undefined
): boolean => {
  if (!settings?.modelPinned || !models) return false;
  const pinned = findAgentModel(models, settings);
  return !pinned || pinned.requiresApiKey;
};
