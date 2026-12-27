import { InvalidCursorError } from "@chia1104/motoko-core";
import { COMPACTION_POLICY } from "@chia1104/motoko-durable";
import type { MotokoEvent } from "@chia1104/motoko-wire";

import { loadKindConfig } from "@chia/agent-host/config";
import { capabilitiesOf } from "@chia/agent-host/kind";
import type { AgentKindAdmitter } from "@chia/agent-host/kind";
import {
  assertWithinAgentQuota,
  claimRunningTurn,
} from "@chia/agent-host/quota";
import { presentEvent } from "@chia/agent-runtime/events";
import { branchSnapshot, historyUpTo } from "@chia/agent-runtime/history";
import { agentSubmission } from "@chia/agent-runtime/message";
import {
  accessOf,
  modelRefOf,
  UnknownAgentModelError,
} from "@chia/agent-runtime/models";
import type { AgentModelRef } from "@chia/agent-runtime/models";
import { ThinkingLevel } from "@chia/agent-runtime/types";
import type {
  AgentSessionDefaults,
  AgentSessionSettings,
} from "@chia/agent-runtime/types";
import {
  createAgentSession,
  deleteAgentSession,
  getAgentSession,
  getAgentSessions,
  softDeleteAgentSession,
  updateAgentSession,
} from "@chia/db/repos/agent";
import type { InsertAgentSessionDTO } from "@chia/db/repos/agent";
import type { AgentSession } from "@chia/db/schema";
import { reportError } from "@chia/observability/report";
import { AppError, AppErrorCode } from "@chia/service-kit/errors";
import { isEnumValue } from "@chia/utils/is";

import type { AgentServiceHost } from "./agent.factory";
import type { AgentKindService, AgentServiceCaller } from "./agent.service";
import {
  conversationBusy,
  conversationOf,
  openRuntime,
  readEvents,
  withConversationErrors,
} from "./conversation";

/** What the session runs with now: its own model, or the kind's when it names none. */
const settingsOf = (
  row: AgentSession,
  defaults: AgentSessionDefaults
): AgentSessionSettings => {
  const model = modelRefOf(row) ?? defaults;
  return {
    providerId: model.providerId,
    modelId: model.modelId,
    thinkingLevel:
      row.thinkingLevel && isEnumValue(ThinkingLevel, row.thinkingLevel)
        ? row.thinkingLevel
        : (defaults.thinkingLevel ?? ThinkingLevel.Off),
    autoApprove: row.autoApprove,
  };
};

const motokoModel = (ref: AgentModelRef) => ({
  provider: ref.providerId,
  modelId: ref.modelId,
});

const summaryOf = (row: AgentSession, defaults: AgentSessionDefaults) => {
  const settings = settingsOf(row, defaults);
  return {
    id: row.id,
    title: row.title,
    kind: row.kind,
    modelId: settings.modelId,
    thinkingLevel: settings.thinkingLevel,
    forkedFromSessionId: row.forkedFromSessionId,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
};

/**
 * One kind's sessions. The row says whose a session is and how it runs, Motoko holds the
 * conversation, and the workflow service drives it. Owns no process state.
 */
export const createAgentKindService = <TState, TConfig extends object>(
  definition: AgentKindAdmitter<TState, TConfig>,
  host: AgentServiceHost
): AgentKindService => {
  /** One `NOT_FOUND` for absent, deleted, another kind's and someone else's. */
  const loadOwned = async (caller: AgentServiceCaller, sessionId: string) => {
    const { db } = caller.context;
    const row = await getAgentSession(db, sessionId);
    const owned =
      row?.deletedAt === null &&
      row.userId === caller.userId &&
      row.kind === definition.kind;
    const state = owned ? await definition.state.load(db, sessionId) : null;
    if (!row || state === null) {
      throw new AppError(AppErrorCode.NotFound, {
        message: `Unknown agent session: ${sessionId}`,
      });
    }
    return { row, state };
  };

  const openOwned = async (caller: AgentServiceCaller, sessionId: string) => {
    const { row, state } = await loadOwned(caller, sessionId);
    const runtime = await openRuntime(definition, host, caller, { sessionId });
    return { row, state, runtime, ...conversationOf(runtime, row) };
  };

  const stop = async (caller: AgentServiceCaller, sessionId: string) => {
    const { row } = await loadOwned(caller, sessionId);
    const runtime = await openRuntime(definition, host, caller, {
      sessionId,
      // Without a mark the run waits for the operator, and has no driver to end it.
      stalledSince: row.runningSince?.toISOString(),
    });
    await conversationOf(runtime, row).conversation.abort();
  };

  const detailOf = async (caller: AgentServiceCaller, sessionId: string) => {
    const { db } = caller.context;
    const { conversation, row, state } = await openOwned(caller, sessionId);
    const [{ defaults }, kindDetail, contextTokens, usage] = await Promise.all([
      loadKindConfig(db, definition),
      definition.state.detail(db, sessionId, state),
      conversation.contextTokens(),
      conversation.usage(),
    ]);
    const { total } = usage;
    return {
      session: summaryOf(row, defaults),
      settings: {
        ...settingsOf(row, defaults),
        modelPinned: modelRefOf(row) !== null,
        defaultModel: {
          providerId: defaults.providerId,
          modelId: defaults.modelId,
        },
      },
      ...kindDetail,
      stats: {
        contextTokens,
        compactable: contextTokens > COMPACTION_POLICY.keepRecentTokens,
        totalTokens:
          total.input + total.output + total.cacheRead + total.cacheWrite,
        costTotal: total.cost,
      },
    };
  };

  /** Writes a session's row and the kind's beside it, or neither. */
  const insertSession = async (
    caller: AgentServiceCaller,
    input: Omit<InsertAgentSessionDTO, "id" | "userId" | "kind">,
    createState: (sessionId: string) => Promise<void>
  ) => {
    const { db } = caller.context;
    const id = crypto.randomUUID();
    await createAgentSession(db, {
      ...input,
      id,
      userId: caller.userId,
      kind: definition.kind,
    });
    try {
      await createState(id);
      return await detailOf(caller, id);
    } catch (error) {
      await deleteAgentSession(db, id);
      throw error;
    }
  };

  /** Throws when the kind does not admit the model for the keys this caller holds. */
  const assertModel = (
    caller: AgentServiceCaller,
    ref: AgentModelRef,
    defaults: AgentSessionDefaults
  ) => {
    definition.models.assert(
      ref,
      accessOf(host.readCredentials(caller.context.headers)),
      defaults
    );
  };

  /**
   * What every run is admitted under, whoever starts it: the quota, a model the caller may use,
   * and a free slot, which `start` gives back when the conversation takes no run after all.
   */
  const startRun = async <T>(
    caller: AgentServiceCaller,
    row: AgentSession,
    start: (settings: AgentSessionSettings) => Promise<T>
  ): Promise<T> => {
    const { db } = caller.context;
    await assertWithinAgentQuota(db, caller);
    const { defaults } = await loadKindConfig(db, definition);
    const settings = settingsOf(row, defaults);
    try {
      assertModel(caller, settings, defaults);
    } catch (cause) {
      if (!(cause instanceof UnknownAgentModelError)) throw cause;
      throw new AppError(AppErrorCode.BadRequest, {
        message: cause.message,
        cause,
      });
    }
    const claim = await claimRunningTurn(db, caller, row.id);
    try {
      return await withConversationErrors(() => start(settings));
    } catch (error) {
      await claim.release();
      throw error;
    }
  };

  /** A settled conversation, cut at a message or whole. */
  const cutConversation = async (
    { conversation, instance }: Awaited<ReturnType<typeof openOwned>>,
    messageId: string | undefined
  ) => {
    const [snapshot, events] = await withConversationErrors(async () => [
      await instance.export(),
      await readEvents(conversation),
    ]);
    const [stored] = snapshot.sessions;
    if (!stored) throw new Error("An instance holds no conversation.");
    const history =
      messageId === undefined
        ? stored.history
        : historyUpTo(stored.history, events, messageId);
    if (!history) {
      throw new AppError(AppErrorCode.NotFound, {
        message: `Message ${messageId} is not in this session.`,
      });
    }
    return { events, history, snapshot, stored };
  };

  const importConversation = async (
    runtime: Awaited<ReturnType<typeof openRuntime>>,
    snapshot: ReturnType<typeof branchSnapshot>
  ) => {
    const instance = crypto.randomUUID();
    const { sessionIds } = await runtime
      .get(definition.kind, instance)
      .import(snapshot);
    const [conversationId] = Object.values(sessionIds);
    if (!conversationId) throw new Error("The import made no conversation.");
    return { instance, conversationId };
  };

  return {
    async listSessions(caller, input) {
      const { db } = caller.context;
      const [rows, { defaults }] = await Promise.all([
        getAgentSessions(db, {
          userId: caller.userId,
          kind: definition.kind,
          limit: input?.limit,
        }),
        loadKindConfig(db, definition),
      ]);
      return {
        items: rows.map((row) => summaryOf(row, defaults)),
        nextCursor: null,
      };
    },

    async createSession(caller, input) {
      const { db } = caller.context;
      const { defaults } = await loadKindConfig(db, definition);
      const instance = crypto.randomUUID();
      const runtime = await openRuntime(definition, host, caller, {
        sessionId: instance,
      });
      const { id: conversationId } = await runtime
        .get(definition.kind, instance)
        .createSession({ model: motokoModel(input.model ?? defaults) });
      return insertSession(
        caller,
        {
          instance,
          conversationId,
          title: input.title,
          providerId: input.model?.providerId,
          modelId: input.model?.modelId,
          thinkingLevel: input.thinkingLevel ?? defaults.thinkingLevel,
          autoApprove: input.autoApprove ?? defaults.autoApprove,
        },
        (sessionId) => definition.state.create(caller, db, sessionId, input)
      );
    },

    getSession: (caller, input) => detailOf(caller, input.sessionId),

    async deleteSession(caller, input) {
      await stop(caller, input.sessionId);
      await softDeleteAgentSession(caller.context.db, input.sessionId);
    },

    async updateSettings(caller, { sessionId, model, ...settings }) {
      await loadOwned(caller, sessionId);
      await updateAgentSession(caller.context.db, sessionId, {
        ...settings,
        // `null` unpins; an absent model leaves the pin as it is.
        ...(model !== undefined && {
          providerId: model?.providerId ?? null,
          modelId: model?.modelId ?? null,
        }),
      });
      return detailOf(caller, sessionId);
    },

    async submit(caller, input) {
      const { db } = caller.context;
      const { command, requestId, sessionId, text } = input;
      if (
        command &&
        !definition.commands.some(({ name }) => name === command.name)
      ) {
        throw new AppError(AppErrorCode.BadRequest, {
          message: `Unknown agent command: /${command.name}`,
        });
      }
      const { row, state } = await loadOwned(caller, sessionId);
      return startRun(caller, row, async (settings) => {
        const { config } = await loadKindConfig(db, definition);
        const { delivered, message, tools } = await definition.admit({
          caller,
          db,
          row,
          state,
          config,
          text,
          command,
          attachments: input.attachments ?? [],
        });
        const runtime = await openRuntime(definition, host, caller, {
          sessionId,
          titleFrom: row.title === null ? text : undefined,
        });
        const { submissionId } = await conversationOf(
          runtime,
          row
        ).conversation.submit({
          ...agentSubmission(message),
          requestId,
          whenBusy: "reject",
          configure: {
            model: motokoModel(settings),
            thinkingLevel: settings.thinkingLevel,
            maxTurns: definition.limits.maxTurns,
            tools,
          },
        });
        // The session has the message; what the kind notes beside it must not fail the request.
        await delivered?.().catch((cause) =>
          reportError(cause, "Could not record a message's delivery", {
            sessionId,
          })
        );
        return { submissionId };
      });
    },

    async continue(caller, { requestId, sessionId }) {
      const { conversation, row } = await openOwned(caller, sessionId);
      const { submissionId } = await startRun(caller, row, (settings) =>
        conversation.continue({
          requestId,
          configure: {
            model: motokoModel(settings),
            thinkingLevel: settings.thinkingLevel,
          },
        })
      );
      return { submissionId };
    },

    async *events(caller, { from, sessionId }, signal) {
      const { conversation, row } = await openOwned(caller, sessionId);
      // The conversation is part of the cursor: a rewind replaces it, and a client that resumes
      // from the one before starts over.
      const prefix = `${row.conversationId}/`;
      const resumed = from?.startsWith(prefix)
        ? from.slice(prefix.length)
        : undefined;
      let cursor = resumed;
      let events: MotokoEvent[] = [];
      const readToHead = async () => {
        const read = conversation.events({ from: cursor, live: false, signal });
        for await (const item of read) {
          events.push(presentEvent(item.event));
          cursor = item.cursor;
        }
      };
      if (from !== undefined && resumed === undefined) {
        events.push({ type: "stream:reset" });
      }
      try {
        await readToHead();
      } catch (error) {
        if (!(error instanceof InvalidCursorError)) throw error;
        cursor = undefined;
        events = [{ type: "stream:reset" }];
        await readToHead();
      }
      yield { events, cursor: cursor && `${prefix}${cursor}` };
      for await (const item of conversation.events({ from: cursor, signal })) {
        yield {
          events: [presentEvent(item.event)],
          cursor: `${prefix}${item.cursor}`,
        };
      }
    },

    async approve(caller, { sessionId, ...decision }) {
      const { conversation, row } = await openOwned(caller, sessionId);
      await startRun(caller, row, () => conversation.approve([decision]));
    },

    abort: (caller, { sessionId }) => stop(caller, sessionId),

    async compact(caller, { customInstructions, sessionId }) {
      const { db } = caller.context;
      const { conversation, instance, row } = await openOwned(
        caller,
        sessionId
      );
      const [session] = await instance.listSessions();
      if (session?.status !== "idle") throw conversationBusy();
      await assertWithinAgentQuota(db, caller);
      const { defaults } = await loadKindConfig(db, definition);
      await withConversationErrors(async () => {
        await conversation.configure({
          model: motokoModel(settingsOf(row, defaults)),
        });
        await conversation.compact({ instructions: customInstructions });
      });
    },

    async rewind(caller, { messageId, sessionId }) {
      const owned = await openOwned(caller, sessionId);
      const { events, history, snapshot, stored } = await cutConversation(
        owned,
        messageId
      );
      if (
        !events.some(
          (event) => event.type === "user" && event.messageId === messageId
        )
      ) {
        throw new AppError(AppErrorCode.BadRequest, {
          message: "A session rewinds to a message you sent.",
        });
      }
      const moved = await importConversation(
        owned.runtime,
        branchSnapshot(snapshot, stored, history, stored.ownUsage)
      );
      await updateAgentSession(caller.context.db, sessionId, moved);
      await owned.conversation.delete();
      return detailOf(caller, sessionId);
    },

    async fork(caller, { messageId, sessionId, title }) {
      const { db } = caller.context;
      const owned = await openOwned(caller, sessionId);
      const { history, snapshot, stored } = await cutConversation(
        owned,
        messageId
      );
      const { row } = owned;
      return insertSession(
        caller,
        {
          ...(await importConversation(
            owned.runtime,
            branchSnapshot(snapshot, stored, history)
          )),
          title: title ?? row.title,
          providerId: row.providerId,
          modelId: row.modelId,
          thinkingLevel: row.thinkingLevel,
          autoApprove: row.autoApprove,
          forkedFromSessionId: row.id,
        },
        (forkedId) => definition.state.fork(db, row.id, forkedId)
      );
    },

    async validateModel(caller, ref) {
      const { defaults } = await loadKindConfig(caller.context.db, definition);
      try {
        assertModel(caller, ref, defaults);
        return null;
      } catch (error) {
        if (error instanceof UnknownAgentModelError) return error.message;
        throw error;
      }
    },

    async listModels(caller) {
      // Listing only needs key presence; plaintext credentials never enter this path.
      const { defaults } = await loadKindConfig(caller.context.db, definition);
      return definition.models.list(
        accessOf(host.readCredentials(caller.context.headers)),
        defaults
      );
    },

    listCapabilities: () => Promise.resolve(capabilitiesOf(definition)),
  };
};
