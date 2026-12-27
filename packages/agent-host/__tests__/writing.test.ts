import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentAttachmentInput } from "@chia/agent-runtime/attachment";
import { CallerTier } from "@chia/auth/tier";
import type { DB } from "@chia/db/client";
import type { WritingSessionConsolidation } from "@chia/db/repos/agent";
import type { FeedDraftRecord } from "@chia/db/repos/drafts";
import { FeedDraftAuthor, FeedReportStatus } from "@chia/db/schema";
import { createFakeContentReadPort } from "@chia/test/fixtures/content-read-port";

import { callerOf, db, runPrepared, sessionRowOf } from "./kind.fixture";

const repo = vi.hoisted(() => ({
  copyWritingSessionDrafts: vi.fn(),
  createWritingAgentSession: vi.fn(),
  getWritingAgentSession: vi.fn(),
  getWritingSessionConsolidation: vi.fn(
    async (): Promise<WritingSessionConsolidation | null> => null
  ),
  touchWritingSessionDrafts: vi.fn(),
  updateWritingSessionConsolidation: vi.fn(),
}));

const drafts = vi.hoisted(() => ({
  getFeedDraft: vi.fn(),
  getFeedDrafts: vi.fn(),
  listFeedDraftChangesSince: vi.fn(async () => []),
  patchFeedDraft: vi.fn(),
}));

const reports = vi.hoisted(() => ({
  getFeedReport: vi.fn(),
  getFeedReportRecord: vi.fn(),
  setFeedReportStatus: vi.fn(async () => true),
}));

const memories = vi.hoisted(() => ({
  listActiveAgentLessons: vi.fn(async () => []),
  listAgentMemoriesBySession: vi.fn(async () => []),
}));

vi.mock("@chia/db/repos/agent", () => repo);
vi.mock("@chia/db/repos/drafts", () => drafts);
vi.mock("@chia/db/repos/feed-reports", () => reports);
vi.mock("@chia/db/repos/agent/memory", () => memories);
const { createWritingAgentExecutor, writingAgentAdmitter: kind } =
  await import("../src/writing");

const caller = callerOf(CallerTier.Root, "author");

const record = (id: number, userId = "author"): FeedDraftRecord => ({
  id,
  feedId: null,
  userId,
  slug: null,
  type: "post",
  defaultLocale: "zh-TW",
  mainImage: null,
  revision: 3,
  contentHash: "hash",
  appliedRevisionId: null,
  appliedHash: null,
  lastAuthor: FeedDraftAuthor.Operator,
  lastSessionId: null,
  createdAt: new Date("2026-09-05T00:00:00Z"),
  updatedAt: new Date("2026-09-05T00:00:00Z"),
  translations: {},
});

const openDraft = vi.fn(async ({ feedId }: { feedId?: number }) => ({
  ...record(99),
  feedId: feedId ?? null,
}));
const listDrafts = vi.fn(async () => [record(7)]);

describe("the writing kind", () => {
  const admit = (
    attachments: AgentAttachmentInput[],
    options: {
      userId?: string;
      command?: { name: string; args: string[] };
    } = {}
  ) =>
    kind.admit({
      caller: { ...caller, userId: options.userId ?? caller.userId },
      db,
      row: sessionRowOf(),
      state: { sessionId: "session-1", drafts: [] },
      config: {},
      text: "Look at this",
      command: options.command,
      attachments,
    });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates a bare extension row and copies draft references on fork", async () => {
    await kind.state.create(caller, db, "session-1", {});
    expect(repo.createWritingAgentSession).toHaveBeenCalledWith(db, {
      sessionId: "session-1",
    });

    repo.getWritingAgentSession.mockResolvedValue({
      sessionId: "session-1",
      drafts: [],
    });
    await kind.state.fork(db, "session-1", "session-2");
    expect(repo.createWritingAgentSession).toHaveBeenLastCalledWith(db, {
      sessionId: "session-2",
    });
    expect(repo.copyWritingSessionDrafts).toHaveBeenCalledWith(
      db,
      "session-1",
      "session-2"
    );
  });

  it("details the drafts the session worked on and drops one that is gone", async () => {
    drafts.getFeedDrafts.mockResolvedValue([record(7)]);

    const detail = await kind.state.detail(db, "session-1", {
      sessionId: "session-1",
      drafts: [
        { draftId: 7, lastSeenRevision: 2, touchedAt: new Date() },
        { draftId: 8, lastSeenRevision: 0, touchedAt: new Date() },
      ],
    });

    expect(detail.drafts?.map((draft) => draft.id)).toEqual([7]);
    expect(drafts.getFeedDrafts).toHaveBeenCalledWith(db, [7, 8]);
    expect(detail.drafts?.[0]).toMatchObject({
      revision: 3,
      createdAt: "2026-09-05T00:00:00.000Z",
    });
  });

  it("describes an attached draft or selection to the model, and records the draft once sent", async () => {
    drafts.getFeedDraft.mockResolvedValue(record(7));

    const { delivered, message } = await admit([
      { type: "draft", id: 7 },
      {
        type: "selection",
        text: "Selected words",
        source: {
          type: "draft",
          id: 7,
          locale: "zh-TW",
          startLine: 2,
          endLine: 3,
        },
      },
    ]);

    expect(message.context).toContain("Selected words");
    expect(message.attachments?.map(({ label }) => label)).toEqual([
      "Draft #7",
      "Draft #7 · zh-TW · lines 2–3",
    ]);
    expect(repo.touchWritingSessionDrafts).not.toHaveBeenCalled();
    await delivered?.();
    expect(repo.touchWritingSessionDrafts).toHaveBeenCalledWith(
      db,
      "session-1",
      [{ draftId: 7, lastSeenRevision: 3 }]
    );
  });

  it("expands a command for the model and shows what the operator typed", async () => {
    const { message } = await admit([], {
      command: { name: "new-post", args: ["durable", "agents"] },
    });
    expect(message.prompt).toContain("Write a new post about: durable agents");
    expect(message.text).toBe("Look at this");
  });

  it("admits a report that exists without touching its status", async () => {
    reports.getFeedReport.mockResolvedValueOnce({
      id: 3,
      status: FeedReportStatus.Open,
    });
    await admit([{ type: "report", id: 3 }]);
    expect(reports.setFeedReportStatus).not.toHaveBeenCalled();

    reports.getFeedReport.mockResolvedValueOnce(undefined);
    await expect(admit([{ type: "report", id: 5 }])).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("refuses a selection from a post or from a draft that is not the caller's", async () => {
    await expect(
      admit([
        {
          type: "selection",
          text: "Selected words",
          source: { type: "feed", id: 1, locale: "en" },
        },
      ])
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      admit([{ type: "feed", id: 1, locale: "en" }])
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // The repository scopes the read to the caller; a foreign draft comes back as null.
    drafts.getFeedDraft.mockImplementation(
      async (_db: DB, id: number, userId: string) =>
        id === 7 && userId === "author" ? record(7) : null
    );
    await expect(
      admit([{ type: "draft", id: 7 }], { userId: "someone-else" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("createWritingAgentExecutor", () => {
  const startMemoryConsolidation = vi.fn(async () => "wf-1");
  const cancelWorkflowRun = vi.fn(async () => undefined);
  /** Stands in for every port method the simulated turn never calls. */
  const unused = () =>
    Promise.reject(new Error("The simulated turn never calls this port."));
  const executor = createWritingAgentExecutor({
    openDraft,
    listDrafts,
    adminId: () => "author",
    createContentPort: ({ onCommitted }) => ({
      ...createFakeContentReadPort<never, never>(),
      applyDraft: async () => {
        onCommitted();
        return { feedId: 5, slug: "post", created: false };
      },
      setPublished: unused,
    }),
    createMemoryPort: () => ({
      save: unused,
      search: unused,
      get: unused,
      listBySession: unused,
      listActiveLessons: unused,
    }),
    createWebPort: () => ({ search: unused, fetchPage: unused }),
    createGitHubPort: () => ({
      resolveRef: unused,
      listTree: unused,
      readFile: unused,
    }),
    startMemoryConsolidation,
    cancelWorkflowRun,
  });
  /** Runs what the kind prepared with the model making `calls`, then settles it. */
  const run = async (
    calls: { name: string; args: Parameters<typeof fauxToolCall>[1] }[] = [],
    outcome = { answered: true }
  ) => {
    const prepared = await executor.prepareRun({
      db,
      row: sessionRowOf(),
      config: {},
    });
    const events = await runPrepared(prepared, "writing", [
      ...calls.map(({ args, name }) =>
        fauxAssistantMessage([fauxToolCall(name, args)], {
          stopReason: "toolUse",
        })
      ),
      fauxAssistantMessage("Done."),
    ]);
    await prepared.settle?.(outcome);
    return events;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    repo.getWritingSessionConsolidation.mockResolvedValue(null);
  });

  it("records every draft the turn observed, at the revision it saw", async () => {
    drafts.getFeedDraft.mockImplementation(async (_db: DB, id: number) =>
      id === 7 ? record(7) : null
    );

    await run([
      { name: "read_draft", args: { draftId: 7 } },
      { name: "open_draft", args: { feedId: 5 } },
    ]);

    expect(openDraft).toHaveBeenCalledWith({
      db,
      adminId: "author",
      sessionId: "session-1",
      feedId: 5,
    });
    expect(repo.touchWritingSessionDrafts).toHaveBeenCalledWith(
      db,
      "session-1",
      [
        { draftId: 7, lastSeenRevision: 3 },
        { draftId: 99, lastSeenRevision: 3 },
      ]
    );
  });

  it("still schedules lesson extraction when recording the observed drafts fails", async () => {
    repo.touchWritingSessionDrafts.mockRejectedValueOnce(
      new Error("deadlock detected")
    );

    await run();

    expect(startMemoryConsolidation).toHaveBeenCalledWith({
      sessionId: "session-1",
      delayMs: 2 * 60 * 60 * 1000,
    });
  });

  it("schedules a delayed lesson extraction after a turn, replacing the one waiting", async () => {
    repo.getWritingSessionConsolidation.mockResolvedValue({
      consolidatedCursor: null,
      consolidatedAt: null,
      consolidationRunId: "wf-0",
    });

    await run();

    expect(cancelWorkflowRun).toHaveBeenCalledWith("wf-0");
    expect(startMemoryConsolidation).toHaveBeenCalledWith({
      sessionId: "session-1",
      delayMs: 2 * 60 * 60 * 1000,
    });
    expect(repo.updateWritingSessionConsolidation).toHaveBeenCalledWith(
      db,
      "session-1",
      { consolidationRunId: "wf-1" }
    );
  });

  it("extracts at once when the turn committed, and never after a turn that did not finish", async () => {
    drafts.getFeedDraft.mockResolvedValue({
      ...record(7),
      feedId: 5,
      translations: {
        "zh-TW": {
          title: "標題",
          excerpt: "摘要",
          description: "描述",
          content: "內文",
        },
      },
    });
    await run([
      {
        name: "commit_draft",
        args: { draftId: 7, revision: 3, confirmation: "Commit." },
      },
    ]);
    expect(startMemoryConsolidation).toHaveBeenCalledWith({
      sessionId: "session-1",
      delayMs: 0,
    });
    expect(cancelWorkflowRun).not.toHaveBeenCalled();

    startMemoryConsolidation.mockClear();
    await run([], { answered: false });
    expect(startMemoryConsolidation).not.toHaveBeenCalled();
  });
});
