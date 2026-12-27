import type { MotokoEvent } from "@chia1104/motoko-wire";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { ORPCError } from "@orpc/server";
import { describe, expect, it, vi } from "vitest";

import { createMcpServer } from "../src/mcp/server";
import type { McpApi } from "../src/mcp/server";

/** Tools are adapters; these cases pin the mapping onto procedures and the fire-and-forget turn. */

const DASH = "http://dash.test";

const connect = async (api: McpApi) => {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = createMcpServer({ api, dashBaseUrl: DASH });
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
};

const textOf = (result: Awaited<ReturnType<Client["callTool"]>>) => {
  const [first] = CallToolResultSchema.parse(result).content;
  return first?.type === "text" ? first.text : "";
};

const fakeApi = (overrides: object = {}): McpApi =>
  /* SAFETY: This fixture implements the router members the tools call. */ ({
    feeds: {
      list: vi.fn(),
      "details-by-id": vi.fn(),
      update: vi.fn(),
      "draft:list": vi.fn(),
      "draft:open": vi.fn(),
      "draft:get": vi.fn(),
      "draft:patch": vi.fn(),
      "draft:edit": vi.fn(),
      "draft:apply": vi.fn(),
      "draft:discard": vi.fn(),
      "draft:revisions": vi.fn(),
      "draft:restore": vi.fn(),
    },
    agent: {
      sessions: {
        create: vi.fn(),
        submit: vi.fn(),
        get: vi.fn(),
        events: vi.fn(),
      },
    },
    ...overrides,
  }) as never;

describe("mcp server", () => {
  it("registers the content and writing tools", async () => {
    const client = await connect(fakeApi());
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "apply_draft",
      "discard_draft",
      "edit_draft",
      "get_draft",
      "get_post",
      "list_draft_revisions",
      "list_drafts",
      "list_posts",
      "open_draft",
      "restore_draft_revision",
      "set_published",
      "update_draft",
      "write_post",
      "writing_status",
    ]);
  });

  it("discards through the draft procedure and answers with the id", async () => {
    const discard = vi.fn().mockResolvedValue(undefined);
    const client = await connect(
      fakeApi({ feeds: { "draft:discard": discard } })
    );

    const result = await client.callTool({
      name: "discard_draft",
      arguments: { draftId: 11, expectedHash: "abc1234" },
    });

    expect(discard).toHaveBeenCalledWith({
      draftId: 11,
      expectedHash: "abc1234",
    });
    expect(JSON.parse(textOf(result))).toEqual({
      draftId: 11,
      discarded: true,
    });
  });

  it("restores a revision by id", async () => {
    const restore = vi.fn().mockResolvedValue({ id: 11, revision: 6 });
    const client = await connect(
      fakeApi({ feeds: { "draft:restore": restore } })
    );

    const result = await client.callTool({
      name: "restore_draft_revision",
      arguments: { draftId: 11, revisionId: 40, expectedHash: "abc1234" },
    });

    expect(restore).toHaveBeenCalledWith({
      draftId: 11,
      revisionId: 40,
      expectedHash: "abc1234",
    });
    expect(JSON.parse(textOf(result))).toEqual({ id: 11, revision: 6 });
  });

  it("lists drafts too and trims each feed to what the model needs", async () => {
    const list = vi.fn().mockResolvedValue({
      items: [
        {
          id: 7,
          slug: "hello",
          type: "post",
          published: false,
          defaultLocale: "zh-TW",
          updatedAt: "2026-09-01T00:00:00.000Z",
          translations: [
            { locale: "zh-TW", title: "哈囉", description: null, content: "x" },
          ],
        },
      ],
      nextCursor: "2026-09-01 00:00:00.123456+00|7",
    });
    const client = await connect(fakeApi({ feeds: { list } }));

    const result = await client.callTool({
      name: "list_posts",
      arguments: { limit: 5 },
    });

    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 5, includeUnpublished: true })
    );
    expect(JSON.parse(textOf(result))).toEqual({
      items: [
        expect.objectContaining({
          id: 7,
          slug: "hello",
          translations: [{ locale: "zh-TW", title: "哈囉", description: null }],
        }),
      ],
      nextCursor: "2026-09-01 00:00:00.123456+00|7",
    });
  });

  it("writes content through the draft and passes the revision it was given", async () => {
    const patch = vi.fn().mockResolvedValue({ id: 3, revision: 5 });
    const client = await connect(fakeApi({ feeds: { "draft:patch": patch } }));

    await client.callTool({
      name: "update_draft",
      arguments: {
        draftId: 3,
        expectedRevision: 4,
        translations: { en: { title: "Hello", content: "# Hi" } },
      },
    });

    expect(patch).toHaveBeenCalledWith({
      draftId: 3,
      expectedRevision: 4,
      translations: { en: { title: "Hello", content: "# Hi" } },
    });
  });

  it("edits a body through the draft edit procedure, target and revision intact", async () => {
    const edit = vi.fn().mockResolvedValue({
      draftId: 3,
      locale: "en",
      revision: 6,
      replacements: 1,
      edits: [{ replacements: 1, line: 3, context: "2\t\n3\tRewritten." }],
    });
    const client = await connect(fakeApi({ feeds: { "draft:edit": edit } }));

    const result = await client.callTool({
      name: "edit_draft",
      arguments: {
        draftId: 3,
        locale: "en",
        edits: [{ oldString: "First paragraph.", newString: "Rewritten." }],
        expectedRevision: 5,
      },
    });

    expect(edit).toHaveBeenCalledWith({
      draftId: 3,
      locale: "en",
      edits: [{ oldString: "First paragraph.", newString: "Rewritten." }],
      expectedRevision: 5,
    });
    expect(JSON.parse(textOf(result))).toMatchObject({
      revision: 6,
      replacements: 1,
      edits: [{ line: 3 }],
    });
  });

  it("publishes through the feed, never the draft", async () => {
    const update = vi.fn().mockResolvedValue(undefined);
    const client = await connect(fakeApi({ feeds: { update } }));

    const result = await client.callTool({
      name: "set_published",
      arguments: { feedId: 7, published: true },
    });

    expect(update).toHaveBeenCalledWith({ feedId: 7, published: true });
    expect(JSON.parse(textOf(result))).toEqual({ feedId: 7, published: true });
  });

  it("returns once the prompt is submitted, without waiting for the answer", async () => {
    const create = vi.fn().mockResolvedValue({ session: { id: "s1" } });
    const submit = vi.fn().mockResolvedValue({ submissionId: "sub-1" });
    const client = await connect(
      fakeApi({ agent: { sessions: { create, submit } } })
    );

    const result = await client.callTool({
      name: "write_post",
      arguments: { prompt: "Write about pnpm catalogs", title: "catalogs" },
    });

    expect(create).toHaveBeenCalledWith({ kind: "writing", title: "catalogs" });
    expect(submit).toHaveBeenCalledWith({
      kind: "writing",
      sessionId: "s1",
      requestId: expect.any(String),
      text: "Write about pnpm catalogs",
      attachments: undefined,
    });
    expect(JSON.parse(textOf(result))).toMatchObject({
      sessionId: "s1",
      draftId: null,
      status: "running",
      reviewUrl: `${DASH}/feed/drafts?agent=open&session=s1`,
    });
  });

  it("hands a post's draft to the agent as an attachment on the prompt", async () => {
    const open = vi.fn().mockResolvedValue({ id: 9 });
    const create = vi.fn().mockResolvedValue({ session: { id: "s1" } });
    const submit = vi.fn().mockResolvedValue({ submissionId: "sub-1" });
    const client = await connect(
      fakeApi({
        feeds: { "draft:open": open },
        agent: { sessions: { create, submit } },
      })
    );

    const result = await client.callTool({
      name: "write_post",
      arguments: { prompt: "Tighten the intro", targetFeedId: 5 },
    });

    expect(open).toHaveBeenCalledWith({ feedId: 5 });
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Tighten the intro",
        attachments: [{ type: "draft", id: 9 }],
      })
    );
    expect(JSON.parse(textOf(result))).toMatchObject({ draftId: 9 });
  });

  it("folds the conversation into a status, the calls that wait and the last reply", async () => {
    const statusOf = async (events: MotokoEvent[], drafts?: object[]) => {
      const closed = vi.fn();
      const follow = vi.fn(async () =>
        (async function* () {
          try {
            yield { events, cursor: "c" };
            throw new Error("The status waited for live events.");
          } finally {
            closed();
          }
        })()
      );
      const get = vi.fn().mockResolvedValue({
        session: { id: "s1", title: "catalogs" },
        drafts,
      });
      const client = await connect(
        fakeApi({ agent: { sessions: { get, events: follow } } })
      );
      const result = await client.callTool({
        name: "writing_status",
        arguments: { sessionId: "s1" },
      });
      expect(closed).toHaveBeenCalledOnce();
      return JSON.parse(textOf(result));
    };

    await expect(
      statusOf(
        [
          { type: "run:start" },
          {
            type: "assistant:end",
            messageId: "m1",
            text: "Draft is ready.",
            stopReason: "toolUse",
          },
          {
            type: "approval:request",
            toolCallId: "c1",
            toolName: "commit_draft",
            tier: "commit",
            args: {},
          },
        ],
        [{ id: 9, slug: "pnpm-catalogs" }]
      )
    ).resolves.toMatchObject({
      status: "awaiting_approval",
      pendingApprovals: [{ toolCallId: "c1", toolName: "commit_draft" }],
      lastReply: "Draft is ready.",
      drafts: [{ id: 9, slug: "pnpm-catalogs" }],
    });
    await expect(statusOf([])).resolves.toMatchObject({
      status: "idle",
      drafts: [],
      lastReply: null,
    });
  });

  it("turns an oRPC error into a tool error the model can read", async () => {
    const get = vi
      .fn()
      .mockRejectedValue(new ORPCError("NOT_FOUND", { message: "gone" }));
    const client = await connect(
      fakeApi({
        agent: { sessions: { get, events: vi.fn() } },
      })
    );

    const result = await client.callTool({
      name: "writing_status",
      arguments: { sessionId: "nope" },
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("NOT_FOUND: gone");
  });
});
