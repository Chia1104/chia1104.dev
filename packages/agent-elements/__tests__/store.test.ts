import type { MotokoEvent } from "@chia1104/motoko-wire";
import { ORPCError } from "@orpc/client";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { AgentAttachmentInput } from "@chia/agent-runtime/attachment";

import { defaultAgentLabels } from "../src/labels.ts";
import { agentQueryKeys } from "../src/queries.ts";
import {
  VIEW_FLUSH_MS,
  canPrompt,
  createAgentSessionStore,
  failureOf,
  isBusy,
  pinnedModelUnavailable,
  statusOf,
} from "../src/store.ts";
import type {
  AgentEventBatch,
  AgentSessionClient,
  AgentSessionDetail,
} from "../src/types.ts";

const detailOf = (title: string | null = "Session"): AgentSessionDetail => ({
  session: {
    id: "s1",
    title,
    kind: "writing",
    createdAt: 0,
    updatedAt: 0,
  },
  settings: {
    providerId: "openai",
    modelId: "gpt-5",
    modelPinned: true,
    defaultModel: { providerId: "openai", modelId: "gpt-5" },
    thinkingLevel: "medium",
    autoApprove: [],
  },
  stats: {
    contextTokens: 0,
    compactable: false,
    totalTokens: 0,
    costTotal: 0,
  },
});

/** One connection to the events; the test controls what arrives and when it ends. */
const channel = () => {
  const queue: AgentEventBatch[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const iterable: AsyncIterable<AgentEventBatch> = {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        while (queue.length === 0 && !closed) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
        const value = queue.shift();
        return value
          ? { value, done: false as const }
          : { value: undefined, done: true as const };
      },
      return: async () => {
        closed = true;
        wake?.();
        return { value: undefined, done: true as const };
      },
    }),
  };
  return {
    iterable,
    push: (events: MotokoEvent[], cursor = "c1") => {
      queue.push({ events, cursor });
      wake?.();
    },
    close: () => {
      closed = true;
      wake?.();
    },
    get closed() {
      return closed;
    },
  };
};

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A followed session, its first batch delivered, with the calls and connections it made. */
const setup = async (
  options: {
    replay?: MotokoEvent[];
    title?: string | null;
  } & Partial<
    Pick<
      Parameters<typeof createAgentSessionStore>[0],
      "context" | "onToolEvent" | "onTurnEnd"
    >
  > = {}
) => {
  const { replay = [], title, ...callbacks } = options;
  const connections: ReturnType<typeof channel>[] = [];
  const events = vi.fn<AgentSessionClient["sessions"]["events"]>(async () => {
    const connection = channel();
    connections.push(connection);
    return connection.iterable;
  });
  const sessions = {
    get: vi.fn(async () => detailOf(title)),
    submit: vi.fn(async () => ({ submissionId: "1" })),
    continue: vi.fn(async () => ({ submissionId: "2" })),
    events,
    approve: vi.fn(async () => ({ toolCallId: "t1", approved: true })),
    abort: vi.fn(async () => ({ sessionId: "s1" })),
    "settings:update": vi.fn(async () => detailOf()),
    compact: vi.fn(async () => ({ sessionId: "s1" })),
    rewind: vi.fn(async () => detailOf()),
    fork: vi.fn(async () => detailOf()),
  };
  const client: AgentSessionClient = {
    sessions,
    models: { list: vi.fn() },
    capabilities: { list: vi.fn() },
    usage: { me: vi.fn() },
  };
  const queryClient = new QueryClient();
  const detailKey = agentQueryKeys.session({ sessionId: "s1" });
  queryClient.setQueryData(detailKey, detailOf(title));
  const invalidate = vi.spyOn(queryClient, "invalidateQueries");
  const store = createAgentSessionStore({
    client,
    queryClient,
    sessionId: "s1",
    ...callbacks,
  });
  onTestFinished(() => {
    store.getState().dispose();
    queryClient.clear();
  });
  expect(store.getState().connection).toBe("hydrating");
  expect(canPrompt(store.getState())).toBe(false);
  store.getState().hydrate();
  await flush();
  connections[0]?.push(replay);
  await flush();
  /** Delivers live events, one batch each, on the newest connection. */
  const live = async (...batch: MotokoEvent[]) => {
    for (const event of batch) connections.at(-1)?.push([event]);
    await flush();
  };
  return { connections, invalidate, live, sessions, store };
};

const user = (text: string, messageId = "u1"): MotokoEvent => ({
  type: "user",
  messageId,
  text,
});
const reply = (text: string, messageId = "a1"): MotokoEvent => ({
  type: "assistant:end",
  messageId,
  text,
  stopReason: "stop",
});
const toolStart = (tier: string, toolCallId = "t1"): MotokoEvent => ({
  type: "tool:start",
  toolCallId,
  toolName: "write_draft",
  label: "Write draft",
  tier,
  args: { draftId: 7 },
});
const toolEnd = (toolCallId = "t1"): MotokoEvent => ({
  type: "tool:end",
  toolCallId,
  toolName: "write_draft",
  status: "ok",
});

describe("createAgentSessionStore", () => {
  it("shows the conversation once its first batch arrives, and follows it live", async () => {
    const onTurnEnd = vi.fn();
    const { invalidate, live, store } = await setup({
      replay: [
        { type: "run:start" },
        user("hello"),
        reply("hi"),
        { type: "run:end", reason: "done" },
      ],
      onTurnEnd,
    });

    expect(store.getState().connection).toBe("live");
    expect(store.getState().view.items).toHaveLength(2);
    expect(canPrompt(store.getState())).toBe(true);
    // What already happened is not news to the host.
    expect(onTurnEnd).not.toHaveBeenCalled();

    await live({ type: "run:start" }, user("more", "u2"), reply("sure", "a2"), {
      type: "run:end",
      reason: "done",
    });

    expect(store.getState().view.items).toHaveLength(4);
    expect(statusOf(store.getState())).toBe("idle");
    expect(onTurnEnd).toHaveBeenCalledOnce();
    expect(invalidate).toHaveBeenCalled();
  });

  it("submits a prompt and shows it until the conversation has it", async () => {
    const { live, sessions, store } = await setup();

    await store.getState().prompt("hello");

    expect(sessions.submit).toHaveBeenCalledWith({
      sessionId: "s1",
      kind: undefined,
      requestId: expect.any(String),
      text: "hello",
      attachments: undefined,
    });
    expect(store.getState().pendingPrompt).toBe("hello");
    expect(isBusy(store.getState())).toBe(true);
    expect(canPrompt(store.getState())).toBe(false);

    await live({ type: "run:start" }, user("hello"));

    expect(store.getState().pendingPrompt).toBeNull();
    expect(statusOf(store.getState())).toBe("running");
  });

  it("returns the prompt to the caller when the request fails", async () => {
    const { sessions, store } = await setup();
    sessions.submit.mockRejectedValueOnce(new Error("offline"));

    await expect(store.getState().prompt("hello")).rejects.toThrow("offline");

    expect(store.getState().pendingPrompt).toBeNull();
    expect(store.getState().failure).toBe("offline");
    expect(canPrompt(store.getState())).toBe(true);
  });

  it("sends a slash command with its parts and the text that was typed", async () => {
    const { sessions, store } = await setup();
    const text = 'Please /rewrite-section "API design" tighten';

    await store
      .getState()
      .command("rewrite-section", ["API design", "tighten"], text);

    expect(sessions.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        text,
        command: {
          name: "rewrite-section",
          args: ["API design", "tighten"],
        },
      })
    );
  });

  it("sends the host context with what it carries, own attachments after it", async () => {
    const context: AgentAttachmentInput[] = [{ type: "draft", id: 7 }];
    const sent = vi.fn();
    const { sessions, store } = await setup({
      context: { attached: () => context, sent },
    });
    const selection: AgentAttachmentInput = {
      type: "selection",
      text: "Selected words",
      source: { type: "feed", id: 3, locale: "en", headingPath: "Setup" },
    };

    const prompted = store.getState().prompt("hello", {
      attachments: [{ type: "draft", id: 7 }, selection],
    });
    // The host learns the context went out once the server took the prompt, not before.
    expect(sent).not.toHaveBeenCalled();
    await prompted;

    expect(sessions.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: [{ type: "draft", id: 7 }, selection],
      })
    );
    expect(sent).toHaveBeenCalledOnce();
  });

  it("throttles a burst of deltas into few view commits, boundaries at once", async () => {
    const { live, store } = await setup();
    const commits: string[] = [];
    store.subscribe((state, previous) => {
      if (state.view === previous.view) return;
      const last = state.view.items.at(-1);
      commits.push(last?.kind === "assistant" ? last.text : (last?.kind ?? ""));
    });

    await live(
      { type: "run:start" },
      user("hello"),
      { type: "assistant:start", messageId: "a1" },
      ...["H", "e", "y"].map((delta): MotokoEvent => ({
        type: "assistant:delta",
        messageId: "a1",
        channel: "text",
        delta,
      }))
    );
    // Boundaries and the first delta commit on arrival; the rest of the burst waits for the interval.
    expect(commits).toEqual(["", "user", "", "H"]);
    await new Promise((resolve) => setTimeout(resolve, VIEW_FLUSH_MS + 5));
    expect(commits).toEqual(["", "user", "", "H", "Hey"]);
  });

  it("hands tool boundaries to the host, and refreshes the detail after a call that wrote", async () => {
    const onToolEvent = vi.fn();
    const { invalidate, live } = await setup({ onToolEvent });
    const start = toolStart("read");

    await live({ type: "run:start" }, start, toolEnd());
    expect(onToolEvent.mock.calls).toEqual([[start], [toolEnd()]]);
    expect(invalidate).not.toHaveBeenCalled();

    await live(toolStart("draft", "t2"), toolEnd("t2"));
    expect(invalidate).toHaveBeenCalledOnce();
  });

  it("reports a call already in flight when it is mounted, and none that settled", async () => {
    const onToolEvent = vi.fn();
    await setup({
      onToolEvent,
      replay: [
        { type: "run:start" },
        toolStart("draft"),
        toolEnd(),
        toolStart("draft", "t2"),
      ],
    });
    expect(onToolEvent.mock.calls).toEqual([[toolStart("draft", "t2")]]);
  });

  it("resumes a dropped stream after the last batch, keeping the view", async () => {
    const { connections, live, sessions, store } = await setup({
      replay: [user("hello")],
    });
    connections[0]?.push([reply("hi")], "c7");
    await flush();

    connections[0]?.close();
    await vi.waitFor(() => expect(connections).toHaveLength(2));

    expect(sessions.events).toHaveBeenLastCalledWith(
      { sessionId: "s1", kind: undefined, from: "c7" },
      { signal: expect.any(AbortSignal) }
    );
    expect(store.getState().connection).toBe("live");
    await live(user("again", "u2"));
    expect(store.getState().view.items).toHaveLength(3);
  });

  it("stops at a refusal rather than asking again", async () => {
    const { connections, sessions, store } = await setup();
    sessions.events.mockRejectedValue(
      new ORPCError("NOT_FOUND", { message: "gone" })
    );

    connections[0]?.close();
    await vi.waitFor(() => expect(store.getState().connection).toBe("lost"));

    expect(store.getState().failure).toBe("gone");
    expect(sessions.events).toHaveBeenCalledTimes(2);
  });

  it("starts over after a rewind, showing the old conversation until the new one arrives", async () => {
    const { connections, store } = await setup({
      replay: [user("first"), reply("one"), user("second", "u2")],
    });

    store.getState().hydrate();
    await flush();
    expect(connections[0]?.closed).toBe(true);
    expect(store.getState().connection).toBe("hydrating");
    expect(store.getState().view.items).toHaveLength(3);

    connections[1]?.push([user("first"), reply("one")]);
    await flush();
    expect(store.getState().view.items).toHaveLength(2);
  });

  it("decides a call and carries a failed run on", async () => {
    const { live, sessions, store } = await setup();
    await live({ type: "run:start" }, toolStart("commit"), {
      type: "approval:request",
      toolCallId: "t1",
      toolName: "write_draft",
      tier: "commit",
      args: {},
    });
    expect(statusOf(store.getState())).toBe("awaiting_approval");
    expect(canPrompt(store.getState())).toBe(false);

    await store.getState().approve("t1", true, "go");
    expect(sessions.approve).toHaveBeenCalledWith({
      sessionId: "s1",
      kind: undefined,
      toolCallId: "t1",
      approved: true,
      comment: "go",
    });

    await live({ type: "run:end", reason: "error", code: "provider" });
    expect(statusOf(store.getState())).toBe("error");
    await store.getState().resume();
    expect(sessions.continue).toHaveBeenCalledWith({
      sessionId: "s1",
      kind: undefined,
      requestId: expect.any(String),
    });
  });

  it("hands the same text to the composer twice as two events", async () => {
    const { store } = await setup();
    store.getState().seedComposer("second");
    store.getState().seedComposer("second");
    expect(store.getState().composerSeed).toEqual({ id: 2, text: "second" });
  });

  it("dispose closes the stream and drops late events", async () => {
    const { connections, live, store } = await setup();
    store.getState().dispose();
    await live(user("hello"));
    expect(connections[0]?.closed).toBe(true);
    expect(store.getState().view.items).toHaveLength(0);
  });
});

describe("failureOf", () => {
  it("shows the catalog sentence for a declared refusal, not the wire code", () => {
    const failure = failureOf(
      new ORPCError("QUOTA_EXCEEDED", {
        data: {
          limitMicros: 300_000,
          usedMicros: 300_000,
          resetAt: "2026-09-07T00:00:00Z",
          timeZone: "Asia/Taipei",
        },
      }),
      defaultAgentLabels
    );
    expect(failure).toContain(
      defaultAgentLabels.quotaExceeded.split("{resetAt}")[0]
    );
    expect(
      failureOf(new ORPCError("TOO_MANY_REQUESTS"), defaultAgentLabels)
    ).toBe(defaultAgentLabels.tooManyTurns);
    expect(
      failureOf(new ORPCError("UNPROCESSABLE_CONTENT"), defaultAgentLabels)
    ).toBe(defaultAgentLabels.messageRefused);
  });

  it("keeps an undeclared error's own message", () => {
    expect(failureOf(new Error("offline"), defaultAgentLabels)).toBe("offline");
  });

  it("quotes the request reference of a failure the service reported", () => {
    const failure = failureOf(
      new ORPCError("INTERNAL_SERVER_ERROR", {
        message: "Internal server error",
        data: { requestId: "req-123" },
      }),
      defaultAgentLabels
    );
    expect(failure).toContain("Internal server error");
    expect(failure).toContain("req-123");
  });
});

describe("pinnedModelUnavailable", () => {
  const settings = {
    providerId: "openai",
    modelId: "gpt-5",
    modelPinned: true,
    defaultModel: { providerId: "vercel-ai-gateway", modelId: "openai/gpt-5" },
    thinkingLevel: "off" as const,
    autoApprove: [],
  };
  const model = (requiresApiKey: boolean) => ({
    providerId: "openai",
    modelId: "gpt-5",
    name: "GPT-5",
    contextWindow: 1,
    supportsReasoning: false,
    supportsImageInput: false,
    requiresApiKey,
  });

  it("is unknown, so false, until the model list has loaded", () => {
    expect(pinnedModelUnavailable(settings, undefined)).toBe(false);
  });

  it("is false for a session that follows the kind default", () => {
    expect(
      pinnedModelUnavailable({ ...settings, modelPinned: false }, [])
    ).toBe(false);
  });

  it("is true when the pinned model needs a key the caller lacks or left the catalogue", () => {
    expect(pinnedModelUnavailable(settings, [model(true)])).toBe(true);
    expect(pinnedModelUnavailable(settings, [])).toBe(true);
    expect(pinnedModelUnavailable(settings, [model(false)])).toBe(false);
  });
});
