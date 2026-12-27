import { foldEvents } from "@chia1104/motoko-wire";
import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vitest";

import type {
  PostSearchHit,
  PostSnapshot,
  TagItem,
} from "@chia/agent-content/types";
import { limitToolCalls } from "@chia/agent-runtime/tools";
import { FeedType, Locale } from "@chia/db/types";
import { sessionEvents, startAgentSession } from "@chia/test/fixtures/agent";
import { createFakeContentReadPort } from "@chia/test/fixtures/content-read-port";

import { createPublicAgent, publicRunLimits } from "../src/agent.ts";
import { publicMessageContext } from "../src/message.ts";
import { ToolName } from "../src/tools/registry.ts";

const URL = "http://localhost:3000/en-US/posts/existing-post";

const content = createFakeContentReadPort<
  PostSearchHit,
  PostSnapshot,
  never,
  TagItem
>({
  searchHits: [
    {
      slug: "existing-post",
      locale: Locale.En,
      url: URL,
      title: "An existing post",
      matches: [{ headingPaths: [], snippet: "…" }],
    },
  ],
  posts: [
    {
      feedId: 1,
      slug: "existing-post",
      url: URL,
      type: FeedType.Post,
      published: true,
      defaultLocale: Locale.En,
      translations: [
        {
          locale: Locale.En,
          url: URL,
          title: "An existing post",
          content: "## Existing section\n\nExisting body.",
        },
      ],
      tagSlugs: ["typescript"],
    },
  ],
});

const callTool = (name: string, args: Record<string, string>) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

describe("the public agent", () => {
  it("searches, reads and answers", async () => {
    const { faux, session } = await startAgentSession(createPublicAgent(), {
      content,
    });
    faux.setResponses([
      callTool(ToolName.SearchPosts, { keyword: "typescript" }),
      callTool(ToolName.GetPost, { slug: "existing-post" }),
      fauxAssistantMessage("See `existing-post`."),
    ]);

    const { submissionId } = await session.submit({
      text: "Is there a post about TypeScript?",
      requestId: "1",
    });

    await expect(session.wait(submissionId)).resolves.toMatchObject({
      status: "answered",
      text: "See `existing-post`.",
    });
    const { items } = foldEvents(await sessionEvents(session));
    expect(items.filter((item) => item.kind === "tool")).toMatchObject([
      { toolName: ToolName.SearchPosts, label: "Search posts", status: "ok" },
      { toolName: ToolName.GetPost, tier: "read", status: "ok" },
    ]);
  });

  it("is told to answer once its tool calls are used up", async () => {
    const calls = publicRunLimits.maxToolCalls + 1;
    const { faux, session } = await startAgentSession(createPublicAgent(), {
      content,
      admitCall: limitToolCalls(publicRunLimits.maxToolCalls),
    });
    faux.setResponses([
      ...Array.from({ length: calls }, (_, index) =>
        callTool(ToolName.SearchPosts, { keyword: `query ${index}` })
      ),
      fauxAssistantMessage("Here is what I found."),
    ]);

    const { submissionId } = await session.submit({
      text: "Search for everything",
      requestId: "1",
    });

    await expect(session.wait(submissionId)).resolves.toMatchObject({
      status: "answered",
    });
    const { items } = foldEvents(await sessionEvents(session));
    const statuses = items.flatMap((item) =>
      item.kind === "tool" ? [item.status] : []
    );
    expect(statuses).toEqual([
      ...Array.from({ length: calls - 1 }, () => "ok"),
      "error",
    ]);
  });
});

describe("publicMessageContext", () => {
  it("tells the time, and nothing about attachments when there are none", async () => {
    const { attachments, context } = await publicMessageContext([], content);
    expect(context).toMatch(/Current time: \d{4}-\d{2}-\d{2}T/);
    expect(attachments).toEqual([]);
  });

  it("quotes a selection with its heading, names the post being read, and skips what it cannot read", async () => {
    const { attachments, context } = await publicMessageContext(
      [
        {
          type: "selection",
          text: "Existing body.",
          source: {
            type: "feed",
            id: 1,
            locale: "en",
            headingPath: "Existing section",
          },
        },
        { type: "feed", id: 1, locale: "en" },
        { type: "feed", id: 99, locale: "en" },
      ],
      content
    );

    expect(context).toContain(
      'Selected in the post "An existing post" (slug `existing-post`, locale en, under "Existing section")'
    );
    expect(context).toContain("Existing body.");
    expect(context).toContain(
      `The visitor is reading the post "An existing post" (slug \`existing-post\`, locale en) at ${URL}`
    );
    expect(context).toContain("A post this agent cannot read; ignore it");
    expect(attachments.map((attachment) => attachment.label)).toEqual([
      "An existing post · Existing section",
      "An existing post",
      "Post #99",
    ]);
  });
});
