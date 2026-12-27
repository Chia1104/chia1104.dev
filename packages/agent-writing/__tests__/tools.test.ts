const { reportError } = vi.hoisted(() => ({ reportError: vi.fn() }));

vi.mock("@chia/observability/report", () => ({ reportError }));

import { describe, expect, it, vi } from "vitest";

import { AgentMemoryKind } from "@chia/db/schema";
import { Locale } from "@chia/db/types";
import { toolContext } from "@chia/test/fixtures/agent";
import { MatchMode } from "@chia/utils/text";

import { createWritingAgent } from "../src/agent.ts";
import { InMemoryDraftStore } from "../src/draft/memory-draft-store.ts";
import { InMemoryMemoryPort } from "../src/memory/memory-port.ts";
import { commitDraftTool } from "../src/tools/commit.tool.ts";
import {
  editDraftContentTool,
  listDraftsTool,
  newDraftTool,
  openDraftTool,
  readDraftTool,
  replaceSectionTool,
  writeDraftTool,
} from "../src/tools/draft.tool.ts";
import {
  githubListTreeTool,
  githubReadFileTool,
  githubResolveRefTool,
  normalizeRepo,
} from "../src/tools/github.tool.ts";
import { fetchUrlTool, webSearchTool } from "../src/tools/retrieval.tool.ts";
import { GitHubEntryType } from "../src/types.ts";
import type { WritingToolContext } from "../src/types.ts";

import {
  createFakeContentPort,
  createFakeGitHubPort,
  createFakeWebPort,
} from "./fixtures.ts";
import type {
  FakeContentPort,
  FakeGitHubPort,
  FakeWebPort,
} from "./fixtures.ts";

const SESSION_ID = "session-1";

type TestContext = WritingToolContext & {
  content: FakeContentPort;
  web: FakeWebPort;
  connectors: { github: FakeGitHubPort };
  draft: InMemoryDraftStore;
  memory: InMemoryMemoryPort;
};

/** Every draft tool addresses the store's first draft. */
const DRAFT_ID = 1;

const createContext = (): TestContext => ({
  content: createFakeContentPort(),
  web: createFakeWebPort(),
  connectors: { github: createFakeGitHubPort() },
  draft: new InMemoryDraftStore([{ id: DRAFT_ID }]),
  memory: new InMemoryMemoryPort(SESSION_ID),
});

describe("webSearchTool", () => {
  it("hands the turn's abort signal to the port, so a stop reaches the request", async () => {
    const context = createContext();
    const controller = new AbortController();

    await webSearchTool.execute(
      { query: "embeddings guide" },
      toolContext(context, controller.signal)
    );
    await fetchUrlTool.execute(
      { url: "https://example.com/" },
      toolContext(context, controller.signal)
    );

    expect(context.web.signals).toEqual([controller.signal, controller.signal]);
  });

  it("normalizes and forwards bare include domains", async () => {
    const context = createContext();

    const result = await webSearchTool.execute(
      {
        query: "embeddings guide",
        includeDomains: ["Developers.OpenAI.com."],
      },
      toolContext(context)
    );

    expect(context.web.searches).toEqual([
      {
        query: "embeddings guide",
        limit: 5,
        includeDomains: ["developers.openai.com"],
        recency: undefined,
      },
    ]);
    expect(result.details).toMatchObject({
      count: 0,
      includeDomains: ["developers.openai.com"],
    });
    expect(result).toMatchObject({
      text: expect.stringContaining("call `fetch_url` directly"),
    });
  });

  it("rejects URLs and paths in includeDomains", async () => {
    const context = createContext();

    await expect(
      webSearchTool.execute(
        {
          query: "pgvector readme",
          includeDomains: ["https://github.com/pgvector/pgvector"],
        },
        toolContext(context)
      )
    ).rejects.toThrow("is not a bare hostname");
    expect(context.web.searches).toHaveLength(0);
  });
});

describe("fetchUrlTool source trail", () => {
  it("records the fetched page as a source memory keyed on its URL", async () => {
    const context = createContext();
    context.web = createFakeWebPort({
      pages: {
        "https://example.com/docs": {
          url: "https://example.com/docs#intro",
          title: "  Example docs  ",
          text: `${"body ".repeat(200)}tail`,
        },
      },
    });

    await fetchUrlTool.execute(
      { url: "https://example.com/docs" },
      toolContext(context)
    );

    const [source] = context.memory.all;
    expect(source).toMatchObject({
      kind: AgentMemoryKind.Source,
      title: "Example docs",
      sourceUrl: "https://example.com/docs#intro",
    });
    // the whole page as the model saw it, not an excerpt
    expect(source?.content).toHaveLength("body ".repeat(200).length + 4);
    expect(source?.content?.endsWith("tail")).toBe(true);
  });

  it("falls back to the hostname for an untitled page and skips an empty one", async () => {
    const context = createContext();
    context.web = createFakeWebPort({
      pages: {
        "https://example.com/a": {
          url: "https://example.com/a",
          text: "some text",
        },
        "https://example.com/empty": {
          url: "https://example.com/empty",
          text: "  ",
        },
      },
    });

    await fetchUrlTool.execute(
      { url: "https://example.com/a" },
      toolContext(context)
    );
    await fetchUrlTool.execute(
      { url: "https://example.com/empty" },
      toolContext(context)
    );

    expect(context.memory.all.map((row) => row.title)).toEqual(["example.com"]);
  });

  it("closes a code fence the cut left open without exceeding the bound, and leaves a closed one alone", async () => {
    const context = createContext();
    const open = `intro\n\n\`\`\`ts\n${"x".repeat(260_000)}`;
    const closed = `\`\`\`ts\ncode\n\`\`\`\n\n${"y".repeat(260_000)}`;
    context.web = createFakeWebPort({
      pages: {
        "https://example.com/open": {
          url: "https://example.com/open",
          text: open,
        },
        "https://example.com/closed": {
          url: "https://example.com/closed",
          text: closed,
        },
      },
    });

    await fetchUrlTool.execute(
      { url: "https://example.com/open" },
      toolContext(context)
    );
    await fetchUrlTool.execute(
      { url: "https://example.com/closed" },
      toolContext(context)
    );

    const [first, second] = context.memory.all;
    expect(first?.content.endsWith("\n```")).toBe(true);
    // the memory service rejects anything past the bound, fence included
    expect(first?.content).toHaveLength(256_000);
    expect(second?.content).toHaveLength(256_000);
    expect(second?.content.endsWith("yyy")).toBe(true);
  });

  it("names the memory and the sections past the cut when a page is truncated", async () => {
    const context = createContext();
    const section = (title: string) => `## ${title}\n\n${"word ".repeat(1500)}`;
    context.web = createFakeWebPort({
      pages: {
        "https://example.com/long": {
          url: "https://example.com/long",
          text: ["Intro", "Setup", "Caveats", "Reference"]
            .map(section)
            .join("\n\n"),
        },
        "https://example.com/short": {
          url: "https://example.com/short",
          text: section("Intro"),
        },
      },
    });

    const long = await fetchUrlTool.execute(
      { url: "https://example.com/long" },
      toolContext(context)
    );
    const short = await fetchUrlTool.execute(
      { url: "https://example.com/short" },
      toolContext(context)
    );

    // the cut falls inside "Caveats": its tail and everything after it are unread
    expect(long.details).toMatchObject({
      truncated: true,
      memoryId: context.memory.all[0]?.id,
      unreadHeadings: ["Caveats", "Reference"],
    });
    expect(long).toMatchObject({
      text: expect.stringContaining(
        `saved as memory #${context.memory.all[0]?.id}`
      ),
    });
    expect(short.details).toMatchObject({
      truncated: false,
      unreadHeadings: [],
    });
    expect(short).toMatchObject({
      text: expect.not.stringContaining("saved as memory"),
    });
  });

  it("never lets the trail fail the fetch", async () => {
    const context = createContext();
    context.web = createFakeWebPort({
      pages: {
        "https://example.com/": { url: "https://example.com/", text: "body" },
      },
    });
    context.memory.save = () => Promise.reject(new Error("memory is down"));
    reportError.mockClear();

    const result = await fetchUrlTool.execute(
      { url: "https://example.com/" },
      toolContext(context)
    );

    expect(result.details).toMatchObject({ url: "https://example.com/" });
    expect(reportError).toHaveBeenCalledOnce();
  });
});

describe("draft slug handling", () => {
  it("normalizes an English candidate when metadata is patched", async () => {
    const context = createContext();

    const result = await writeDraftTool.execute(
      {
        draftId: DRAFT_ID,
        slug: "Embedding RAG Architecture",
      },
      toolContext(context)
    );

    expect(result.details).toMatchObject({
      feedMeta: { slug: "embedding-rag-architecture" },
    });
  });

  it("rejects a localized title instead of producing a mixed slug", async () => {
    const context = createContext();

    await expect(
      writeDraftTool.execute(
        {
          draftId: DRAFT_ID,
          slug: "Embedding 與 RAG 架構",
        },
        toolContext(context)
      )
    ).rejects.toThrow("must be an English/ASCII phrase");
    await expect(context.draft.get(DRAFT_ID)).resolves.toMatchObject({
      slug: null,
    });
  });

  it("writes both locales, their metadata and the slug as one revision", async () => {
    const context = createContext();
    const before = (await context.draft.get(DRAFT_ID)).revision;

    const result = await writeDraftTool.execute(
      {
        draftId: DRAFT_ID,
        slug: "Two Locales",
        defaultLocale: "zh-TW",
        translations: {
          "zh-TW": { title: "標題", content: "## 內文", description: "描述" },
          en: { title: "Title", content: "## Body" },
        },
      },
      toolContext(context)
    );

    const draft = await context.draft.get(DRAFT_ID);
    expect(draft.revision).toBe(before + 1);
    expect(draft).toMatchObject({
      slug: "two-locales",
      defaultLocale: "zh-TW",
      translations: {
        "zh-TW": { title: "標題", content: "## 內文", description: "描述" },
        en: { title: "Title", content: "## Body" },
      },
    });
    expect(result.details).toMatchObject({
      feedMeta: { slug: "two-locales" },
      translations: {
        "zh-TW": { title: "標題", lineCount: 1 },
        en: { title: "Title", lineCount: 1 },
      },
      warnings: [],
    });
  });

  /**
   * A strict tool schema makes the model send every field, `null` for the ones it means to
   * leave, so `null` cannot also mean "clear".
   */
  it("clears optional metadata on an empty string and leaves an omitted field alone", async () => {
    const context = createContext();
    await context.draft.write(DRAFT_ID, {
      meta: { slug: "a-post", mainImage: "https://example.com/cover.png" },
      translations: {
        en: { title: "Title", excerpt: "E", description: "D" },
        "zh-TW": { title: "標題", excerpt: "摘要", description: "描述" },
      },
    });

    const result = await writeDraftTool.execute(
      {
        draftId: DRAFT_ID,
        mainImage: "",
        translations: {
          en: { excerpt: "" },
          "zh-TW": { description: "" },
        },
      },
      toolContext(context)
    );

    expect(await context.draft.get(DRAFT_ID)).toMatchObject({
      slug: "a-post",
      mainImage: null,
      translations: {
        en: { title: "Title", excerpt: null, description: "D" },
        "zh-TW": { title: "標題", excerpt: "摘要", description: null },
      },
    });
    expect(result.details).toMatchObject({
      feedMeta: { slug: "a-post", mainImage: null },
      translations: {
        en: { title: "Title", excerpt: null, description: "D" },
        "zh-TW": { excerpt: "摘要", description: null },
      },
    });
  });

  const stageDraft = async (context: TestContext) => {
    const draft = await context.draft.write(DRAFT_ID, {
      meta: { defaultLocale: "en", slug: "a-post" },
      translations: { en: { title: "A post", content: "## Body" } },
    });
    return draft.revision;
  };

  it("commits the revision it names and nothing newer", async () => {
    const context = createContext();
    const revision = await stageDraft(context);
    const commit = {
      draftId: DRAFT_ID,
      revision,
      confirmation: "Commit.",
      allowEmptyMetadata: true,
    };
    const { contentHash } = await context.draft.get(DRAFT_ID);

    await commitDraftTool.execute(commit, toolContext(context));
    expect(context.content.commits).toEqual([
      { draftId: DRAFT_ID, expectedHash: contentHash, message: "Commit." },
    ]);

    // The operator approved the revision they saw; the editor has saved since.
    await context.draft.write(DRAFT_ID, {
      translations: { en: { content: "## Another body" } },
    });
    await expect(
      commitDraftTool.execute(commit, toolContext(context))
    ).rejects.toThrow("it was edited since");
    expect(context.content.commits).toHaveLength(1);
  });

  it("refuses a commit before approval while metadata is empty, unless the model owns it", async () => {
    const context = createContext();
    const revision = await stageDraft(context);
    const check = (input: {
      revision?: number;
      allowEmptyMetadata?: boolean;
    }) =>
      commitDraftTool.check?.(
        { draftId: DRAFT_ID, revision, confirmation: "Commit.", ...input },
        toolContext(context)
      );

    await expect(check({})).rejects.toThrow(/en: excerpt, description/);
    await expect(check({ allowEmptyMetadata: true })).resolves.toBeUndefined();

    const filled = await context.draft.write(DRAFT_ID, {
      translations: { en: { excerpt: "E", description: "D" } },
    });
    await expect(check({})).rejects.toThrow(/not \d+: it was edited since/);
    await expect(check({ revision: filled.revision })).resolves.toBeUndefined();
  });

  it("treats an empty per-locale object as nothing to write", async () => {
    const context = createContext();
    const before = (await context.draft.get(DRAFT_ID)).revision;

    await expect(
      writeDraftTool.execute(
        {
          draftId: DRAFT_ID,
          translations: { en: {} },
        },
        toolContext(context)
      )
    ).rejects.toThrow("Nothing to write");
    const after = await context.draft.get(DRAFT_ID);
    expect(after.revision).toBe(before);
    expect(after.translations.en).toBeUndefined();
  });

  it("requires an explicit slug before creating a feed", async () => {
    const context = createContext();
    await context.draft.patchFeedMeta(DRAFT_ID, { defaultLocale: Locale.En });
    await context.draft.patchTranslation(DRAFT_ID, Locale.En, {
      title: "Embedding RAG architecture",
      content: "## Architecture",
    });

    await expect(
      commitDraftTool.execute(
        {
          draftId: DRAFT_ID,
          revision: (await context.draft.get(DRAFT_ID)).revision,
          confirmation: "Create the staged post.",
        },
        toolContext(context)
      )
    ).rejects.toThrow("needs an English/ASCII slug");
    expect(context.content.commits).toHaveLength(0);
  });

  it("lands an exact edit on the body the operator saved in between", async () => {
    const context = createContext();
    await context.draft.patchTranslation(DRAFT_ID, Locale.En, {
      content: "## Title\n\nFirst paragraph.\n\nSecond paragraph.",
    });
    context.draft.operatorEdit(DRAFT_ID, Locale.En, {
      content:
        "## Title\n\nFirst paragraph.\n\nSecond paragraph.\n\nOperator note.",
    });

    const result = await editDraftContentTool.execute(
      {
        draftId: DRAFT_ID,
        locale: "en",
        edits: [{ oldString: "First paragraph.", newString: "Rewritten." }],
      },
      toolContext(context)
    );

    expect(result.details).toMatchObject({
      replacements: 1,
      edits: [{ line: 3, replacements: 1 }],
    });
    expect(result).toMatchObject({
      text: expect.stringContaining("3\tRewritten."),
    });
    expect((await context.draft.get(DRAFT_ID)).translations.en?.content).toBe(
      "## Title\n\nRewritten.\n\nSecond paragraph.\n\nOperator note."
    );
  });

  it("applies a batch in order as one revision and refuses the whole batch on one miss", async () => {
    const context = createContext();
    await context.draft.patchTranslation(DRAFT_ID, Locale.En, {
      content: "alpha\nbeta\ngamma",
    });
    const before = (await context.draft.get(DRAFT_ID)).revision;

    const result = await editDraftContentTool.execute(
      {
        draftId: DRAFT_ID,
        locale: "en",
        edits: [
          { oldString: "gamma", newString: "GAMMA" },
          { oldString: "alpha", newString: "a" },
        ],
      },
      toolContext(context)
    );
    const after = await context.draft.get(DRAFT_ID);
    expect(after.translations.en?.content).toBe("a\nbeta\nGAMMA");
    expect(after.revision).toBe(before + 1);
    expect(result.details).toMatchObject({
      replacements: 2,
      edits: [{ line: 3 }, { line: 1 }],
    });

    await expect(
      editDraftContentTool.execute(
        {
          draftId: DRAFT_ID,
          locale: "en",
          edits: [
            { oldString: "beta", newString: "b" },
            { oldString: "missing", newString: "x" },
          ],
        },
        toolContext(context)
      )
    ).rejects.toThrow(/Edit 2 of 2 was not applied/);
    expect((await context.draft.get(DRAFT_ID)).translations.en?.content).toBe(
      "a\nbeta\nGAMMA"
    );
  });

  it("lands a target that differs only in whitespace or quote style, and says so", async () => {
    const context = createContext();
    await context.draft.patchTranslation(DRAFT_ID, Locale.En, {
      content: "## Title\n\nShe said \u201Chello\u201D \u2014 twice.  \n\nEnd.",
    });

    const result = await editDraftContentTool.execute(
      {
        draftId: DRAFT_ID,
        locale: "en",
        edits: [
          { oldString: 'She said "hello" - twice.', newString: "Rewritten." },
        ],
      },
      toolContext(context)
    );

    expect(result.details).toMatchObject({
      edits: [{ match: MatchMode.Punctuation, line: 3 }],
    });
    expect(result).toMatchObject({
      text: expect.stringContaining("matched reading curly quotes"),
    });
    expect((await context.draft.get(DRAFT_ID)).translations.en?.content).toBe(
      "## Title\n\nRewritten.  \n\nEnd."
    );
  });

  it("refuses an ambiguous target with the way forward, instead of guessing", async () => {
    const context = createContext();
    await context.draft.patchTranslation(DRAFT_ID, Locale.En, {
      content: "same line\nsame line",
    });

    await expect(
      editDraftContentTool.execute(
        {
          draftId: DRAFT_ID,
          locale: "en",
          edits: [{ oldString: "same line", newString: "changed" }],
        },
        toolContext(context)
      )
    ).rejects.toThrow(/matches 2 places/);
    expect((await context.draft.get(DRAFT_ID)).translations.en?.content).toBe(
      "same line\nsame line"
    );
  });

  it("refuses a whole-body write over an operator edit the model has not read", async () => {
    const context = createContext();
    await context.draft.patchTranslation(DRAFT_ID, Locale.En, {
      content: "## Old",
    });
    context.draft.operatorEdit(DRAFT_ID, Locale.En, {
      content: "## Operator version",
    });

    await expect(
      writeDraftTool.execute(
        {
          draftId: DRAFT_ID,
          translations: { en: { content: "## Model version" } },
        },
        toolContext(context)
      )
    ).rejects.toThrow("Someone else changed en.content");
    expect((await context.draft.get(DRAFT_ID)).translations.en?.content).toBe(
      "## Operator version"
    );
  });

  it("names a discarded draft instead of writing into the void", async () => {
    const context = createContext();
    context.draft.discard(DRAFT_ID);

    await expect(
      writeDraftTool.execute(
        {
          draftId: DRAFT_ID,
          translations: { en: { content: "## Body" } },
        },
        toolContext(context)
      )
    ).rejects.toThrow("does not exist or was discarded");
  });

  it("lists open drafts with the id the other tools take, and opens a post's draft once", async () => {
    const context = createContext();
    await context.draft.patchTranslation(DRAFT_ID, Locale.En, {
      title: "First",
    });

    const listed = await listDraftsTool.execute({}, toolContext(context));
    expect(listed.details).toMatchObject({
      drafts: [{ id: DRAFT_ID, title: "First", locales: ["en"] }],
    });

    const opened = await openDraftTool.execute(
      { feedId: 42 },
      toolContext(context)
    );
    const again = await openDraftTool.execute(
      { feedId: 42 },
      toolContext(context)
    );
    expect(opened.details).toMatchObject({ feedId: 42 });
    expect(again.details).toEqual(opened.details);
    expect(await context.draft.list()).toHaveLength(2);

    // A new post has no id, so its tool takes none.
    const fresh = await newDraftTool.execute({}, toolContext(context));
    expect(fresh.details).toMatchObject({ feedId: null });
    expect(fresh.details).not.toMatchObject({ draftId: DRAFT_ID });
    expect(await context.draft.list()).toHaveLength(3);
  });

  it("refuses a body in the other locale's language, warns after an edit and blocks the commit", async () => {
    const context = createContext();
    const chinese =
      "這一段說明索引是怎麼建立的，以及規劃器為什麼會選擇它而不是全表掃描。".repeat(
        4
      );

    await expect(
      writeDraftTool.execute(
        {
          draftId: DRAFT_ID,
          translations: { en: { title: "Title", content: chinese } },
        },
        toolContext(context)
      )
    ).rejects.toThrow("en locale takes English prose");
    expect((await context.draft.get(DRAFT_ID)).translations.en).toBeUndefined();

    await context.draft.write(DRAFT_ID, {
      meta: { defaultLocale: "en", slug: "a-post" },
      translations: {
        en: {
          title: "A post",
          content: "## Body\n\nShort.",
          excerpt: "E",
          description: "D",
        },
      },
    });
    const edited = await editDraftContentTool.execute(
      {
        draftId: DRAFT_ID,
        locale: "en",
        edits: [{ oldString: "Short.", newString: chinese }],
      },
      toolContext(context)
    );
    expect(edited.details).toMatchObject({
      replacements: 1,
      warning: expect.stringContaining("English prose"),
    });
    await expect(
      commitDraftTool.check?.(
        {
          draftId: DRAFT_ID,
          revision: (await context.draft.get(DRAFT_ID)).revision,
          confirmation: "Commit.",
        },
        toolContext(context)
      )
    ).rejects.toThrow("English prose");
  });

  it("does not expose the obsolete slugify tool", () => {
    expect(createWritingAgent().tools.map((tool) => tool.name)).not.toContain(
      "slugify"
    );
  });
});

describe("normalizeRepo", () => {
  it("accepts owner/name and github.com URLs, lower-cased and without .git", () => {
    expect(normalizeRepo("Chia1104/chia1104.dev")).toBe(
      "chia1104/chia1104.dev"
    );
    expect(
      normalizeRepo(
        "https://github.com/Chia1104/Chia1104.dev/blob/main/README.md"
      )
    ).toBe("chia1104/chia1104.dev");
    expect(normalizeRepo("github.com/owner/repo.git")).toBe("owner/repo");
  });

  it("rejects anything without an owner and a name", () => {
    expect(() => normalizeRepo("chia1104")).toThrow("is not a repository");
    expect(() => normalizeRepo("https://gitlab.com/a/b")).toThrow(
      "is not a repository"
    );
  });
});

describe("github tools", () => {
  it("resolves the ref through the port with the normalized repo and the turn's signal", async () => {
    const context = createContext();
    const controller = new AbortController();

    const result = await githubResolveRefTool.execute(
      { repo: "https://github.com/Owner/Repo", ref: " v1.2.0 " },
      toolContext(context, controller.signal)
    );

    expect(context.connectors.github.calls).toEqual([
      { method: "resolveRef", input: { repo: "owner/repo", ref: "v1.2.0" } },
    ]);
    expect(context.connectors.github.signals).toEqual([controller.signal]);
    expect(result.details).toMatchObject({ repo: "owner/repo", ref: "v1.2.0" });
    expect(result).toMatchObject({
      text: expect.stringContaining("Cite files as `path@0123456`"),
    });
  });

  it("lists a directory with trailing slashes on subdirectories and sizes on files", async () => {
    const context = createContext();
    context.connectors.github = createFakeGitHubPort({
      trees: {
        "owner/repo/src": [
          { path: "src/tools", type: GitHubEntryType.Dir },
          {
            path: "src/index.ts",
            type: GitHubEntryType.File,
            size: 120,
          },
        ],
      },
    });

    const result = await githubListTreeTool.execute(
      {
        repo: "owner/repo",
        path: "/src/",
      },
      toolContext(context)
    );

    expect(context.connectors.github.calls[0]).toEqual({
      method: "listTree",
      input: {
        repo: "owner/repo",
        ref: undefined,
        path: "src",
        recursive: false,
      },
    });
    expect(result).toMatchObject({
      text: expect.stringContaining("src/tools/\nsrc/index.ts (120 B)"),
    });
    expect(result.details).toMatchObject({
      path: "src",
      count: 2,
      truncated: false,
    });
  });

  it("reads a line range and reports the permalink at the resolved sha", async () => {
    const context = createContext();
    context.connectors.github = createFakeGitHubPort({
      files: { "owner/repo/src/index.ts": "one\ntwo\nthree\nfour" },
    });

    const result = await githubReadFileTool.execute(
      {
        repo: "owner/repo",
        path: "./src/index.ts",
        startLine: 2,
        endLine: 3,
      },
      toolContext(context)
    );

    expect(result).toMatchObject({
      text:
        "# owner/repo/src/index.ts @ 0123456 (lines 2–3 of 4)\n" +
        "<https://github.com/owner/repo/blob/0123456789abcdef0123456789abcdef01234567/src/index.ts>\n\n" +
        "two\nthree",
    });
    expect(result.details).toMatchObject({
      startLine: 2,
      endLine: 3,
      lineCount: 4,
      truncated: false,
    });
  });

  it("refuses a line range outside the file and a path that is the root", async () => {
    const context = createContext();
    context.connectors.github = createFakeGitHubPort({
      files: { "owner/repo/a.txt": "only" },
    });

    await expect(
      githubReadFileTool.execute(
        {
          repo: "owner/repo",
          path: "a.txt",
          startLine: 3,
        },
        toolContext(context)
      )
    ).rejects.toThrow("outside the file");
    await expect(
      githubReadFileTool.execute(
        {
          repo: "owner/repo",
          path: "/",
        },
        toolContext(context)
      )
    ).rejects.toThrow("must name a file");
  });

  it("lists every github tool as read tier with a stable transcript line", () => {
    const names = createWritingAgent().tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "github_resolve_ref",
        "github_list_tree",
        "github_read_file",
      ])
    );
  });
});

const SECTIONED = [
  "Intro paragraph.",
  "",
  "## Setup",
  "",
  "Install it.",
  "",
  "### Install",
  "",
  "Run the command.",
  "",
  "## Caveats",
  "",
  "None yet.",
].join("\n");

describe("readDraftTool", () => {
  it("prefixes a body read with its outline and reads one section or a line range", async () => {
    const context = createContext();
    await context.draft.patchTranslation(DRAFT_ID, Locale.En, {
      title: "T",
      content: SECTIONED,
    });

    const whole = await readDraftTool.execute(
      {
        draftId: DRAFT_ID,
        locale: "en",
      },
      toolContext(context)
    );
    expect(whole).toMatchObject({
      text: expect.stringContaining(
        "line 3 (h2): Setup\nline 7 (h3): Setup > Install\nline 11 (h2): Caveats"
      ),
    });
    expect(whole.details).toMatchObject({
      lineCount: 13,
      outline: [
        { line: 3, level: 2, path: "Setup" },
        { line: 7, level: 3, path: "Setup > Install" },
        { line: 11, level: 2, path: "Caveats" },
      ],
    });

    const section = await readDraftTool.execute(
      {
        draftId: DRAFT_ID,
        locale: "en",
        heading: "Setup > Install",
      },
      toolContext(context)
    );
    expect(section).toMatchObject({
      text: expect.stringContaining("7\t### Install\n8\t\n9\tRun the command."),
    });
    expect(section.details).toMatchObject({
      heading: "Setup > Install",
      lineCount: 3,
    });

    const range = await readDraftTool.execute(
      {
        draftId: DRAFT_ID,
        locale: "en",
        fromLine: 11,
        toLine: 40,
      },
      toolContext(context)
    );
    expect(range).toMatchObject({
      text: expect.stringContaining("11\t## Caveats\n12\t\n13\tNone yet."),
    });
    expect(range.details).toMatchObject({ lines: { from: 11, to: 13 } });
  });

  it("narrows a section to the lines given with it", async () => {
    const context = createContext();
    await context.draft.patchTranslation(DRAFT_ID, Locale.En, {
      content: SECTIONED,
    });

    const both = await readDraftTool.execute(
      {
        draftId: DRAFT_ID,
        locale: "en",
        heading: "Setup",
        fromLine: 1,
        toLine: 5,
      },
      toolContext(context)
    );
    expect(both).toMatchObject({
      text: expect.stringContaining('Section "Setup", lines 3-5 of 13'),
    });
    expect(both.details).toMatchObject({
      heading: "Setup",
      lines: { from: 3, to: 5 },
    });

    await expect(
      readDraftTool.execute(
        {
          draftId: DRAFT_ID,
          locale: "en",
          heading: "Caveats",
          toLine: 5,
        },
        toolContext(context)
      )
    ).rejects.toThrow(/outside section "Caveats"/);
    await expect(
      readDraftTool.execute(
        {
          draftId: DRAFT_ID,
          locale: "en",
          fromLine: 20,
        },
        toolContext(context)
      )
    ).rejects.toThrow(/outside the body \(13 lines\)/);
  });

  it("refuses an unknown heading with the outline", async () => {
    const context = createContext();
    await context.draft.patchTranslation(DRAFT_ID, Locale.En, {
      content: SECTIONED,
    });
    await expect(
      readDraftTool.execute(
        {
          draftId: DRAFT_ID,
          locale: "en",
          heading: "Install",
        },
        toolContext(context)
      )
    ).rejects.toThrow(/No section at heading "Install".*Setup > Install/s);
  });
});

describe("replaceSectionTool", () => {
  it("replaces a heading's section with its subsections as one exact edit", async () => {
    const context = createContext();
    await context.draft.patchTranslation(DRAFT_ID, Locale.En, {
      content: SECTIONED,
    });
    const before = (await context.draft.get(DRAFT_ID)).revision;

    const result = await replaceSectionTool.execute(
      {
        draftId: DRAFT_ID,
        locale: "en",
        heading: "Setup",
        content: "## Getting started\n\nOne step.",
      },
      toolContext(context)
    );

    const after = await context.draft.get(DRAFT_ID);
    expect(after.translations.en?.content).toBe(
      "Intro paragraph.\n\n## Getting started\n\nOne step.\n\n## Caveats\n\nNone yet."
    );
    expect(after.revision).toBe(before + 1);
    expect(result.details).toMatchObject({
      heading: "Setup",
      deleted: false,
      edits: [{ match: MatchMode.Exact, line: 3, replacements: 1 }],
    });
    expect(result).toMatchObject({
      text: expect.stringContaining('Replaced section "Setup" (was lines 3-9)'),
    });
  });

  it("deletes a section together with the blank lines before it", async () => {
    const context = createContext();
    await context.draft.patchTranslation(DRAFT_ID, Locale.En, {
      content: SECTIONED,
    });

    const result = await replaceSectionTool.execute(
      {
        draftId: DRAFT_ID,
        locale: "en",
        heading: "Caveats",
        content: "",
      },
      toolContext(context)
    );

    expect(result).toMatchObject({
      text: expect.stringContaining(
        'Deleted section "Caveats" (was lines 11-13)'
      ),
    });
    expect((await context.draft.get(DRAFT_ID)).translations.en?.content).toBe(
      "Intro paragraph.\n\n## Setup\n\nInstall it.\n\n### Install\n\nRun the command."
    );
  });

  it("refuses content that drops the heading line, and an operator edit made since the read", async () => {
    const context = createContext();
    await context.draft.patchTranslation(DRAFT_ID, Locale.En, {
      content: SECTIONED,
    });

    await expect(
      replaceSectionTool.execute(
        {
          draftId: DRAFT_ID,
          locale: "en",
          heading: "Caveats",
          content: "Prose only.",
        },
        toolContext(context)
      )
    ).rejects.toThrow(/must start with the section's heading line/);

    const original = context.draft.get.bind(context.draft);
    vi.spyOn(context.draft, "get").mockImplementationOnce(async (id) => {
      const draft = await original(id);
      context.draft.operatorEdit(DRAFT_ID, Locale.En, {
        content: SECTIONED.replace("None yet.", "Some now."),
      });
      return draft;
    });
    await expect(
      replaceSectionTool.execute(
        {
          draftId: DRAFT_ID,
          locale: "en",
          heading: "Caveats",
          content: "## Caveats\n\nNew.",
        },
        toolContext(context)
      )
    ).rejects.toThrow(/was not applied/);
    expect(
      (await context.draft.get(DRAFT_ID)).translations.en?.content
    ).toContain("Some now.");
  });
});
