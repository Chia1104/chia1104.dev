import { describe, expect, it, vi } from "vitest";

import { toolContext } from "@chia/test/fixtures/agent";

import { getPostTool } from "../src/tools/read.tool.ts";
import type { ContentReadPort } from "../src/types.ts";

const createContent = (): ContentReadPort => ({
  searchPosts: vi.fn(() => Promise.resolve({ hits: [], answerable: null })),
  getPost: vi.fn(() => Promise.resolve(null)),
  listPosts: vi.fn(() => Promise.resolve({ posts: [], total: 0 })),
  listTags: vi.fn(() => Promise.resolve([])),
});

describe("getPostTool", () => {
  it("requires only a slug in the model-facing schema", () => {
    const { schema } = getPostTool.jsonSchema;

    expect(schema).toMatchObject({
      properties: {
        slug: { minLength: 1 },
      },
      required: ["slug"],
    });
    expect(schema.properties).not.toHaveProperty("feedId");
  });

  it("ignores an extra feedId and looks up the supplied slug", async () => {
    const content = createContent();
    const providerArguments = { slug: "correct-slug", feedId: 1 };

    await expect(
      getPostTool.execute(providerArguments, toolContext({ content }))
    ).rejects.toThrow('No post found for slug "correct-slug".');
    expect(content.getPost).toHaveBeenCalledWith({
      slug: "correct-slug",
      locale: undefined,
    });
  });
});
