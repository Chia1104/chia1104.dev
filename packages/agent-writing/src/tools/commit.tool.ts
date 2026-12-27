import type { CheckContext, ToolContext } from "@chia1104/motoko-core";
import * as z from "zod";

import { defineAgentTool, jsonBlock } from "@chia/agent-runtime/tools";

import { languageMismatch, localesOf } from "../draft/operations.ts";
import type { DraftStore } from "../ports.ts";
import { WritingToolTier } from "../types.ts";
import type { FeedDraft, WritingToolContext } from "../types.ts";

import { ToolName } from "./registry.ts";
import { DraftIdSchema } from "./schema.ts";

/** The only tools that touch published data. No delete or image upload. */

/** Why a draft cannot be applied yet; the apply service rejects the same cases. */
const commitBlocker = (draft: FeedDraft): string | undefined => {
  const locales = localesOf(draft.translations);
  if (locales.length === 0) {
    return "The draft is empty. Write at least one locale before committing.";
  }
  if (!draft.translations[draft.defaultLocale]) {
    return `No draft for the default locale "${draft.defaultLocale}". Either write it or change defaultLocale with write_draft.`;
  }
  const untitled = locales.filter(
    (locale) => !draft.translations[locale]?.title?.trim()
  );
  if (untitled.length > 0) {
    return `These locales have no title: ${untitled.join(", ")}. Every translation needs one.`;
  }
  for (const locale of locales) {
    const mismatch = languageMismatch(
      locale,
      draft.translations[locale]?.content ?? ""
    );
    if (mismatch) return mismatch;
  }
  if (draft.feedId === null && !draft.slug) {
    return "A new post needs an English/ASCII slug. Set one with write_draft before committing.";
  }
  return undefined;
};

const METADATA_FIELDS = ["excerpt", "description"] as const;

/** Per locale, the optional metadata still empty, as `"en: excerpt, description"`. */
const metadataGapsOf = (draft: FeedDraft): string[] =>
  localesOf(draft.translations).flatMap((locale) => {
    const translation = draft.translations[locale];
    const missing = METADATA_FIELDS.filter((field) => !translation?.[field]);
    return missing.length > 0 ? [`${locale}: ${missing.join(", ")}`] : [];
  });

/**
 * The draft at the revision a commit names, once it can be applied. The operator approves the
 * call as they see it, so a draft edited since is refused rather than committed unseen. Checked
 * before the approval, and again when the approved call runs.
 */
const committableDraft = async (
  store: Pick<DraftStore, "get">,
  params: { draftId: number; revision: number; allowEmptyMetadata?: boolean }
): Promise<FeedDraft> => {
  const draft = await store.get(params.draftId);
  if (draft.revision !== params.revision) {
    throw new Error(
      `Draft ${draft.id} is at revision ${draft.revision}, not ${params.revision}: it was edited since. Read it again before committing.`
    );
  }
  const blocker = commitBlocker(draft);
  if (blocker) throw new Error(blocker);
  const gaps = metadataGapsOf(draft);
  if (gaps.length > 0 && !params.allowEmptyMetadata) {
    throw new Error(
      `Metadata still empty — ${gaps.join("; ")}. Fill it with write_draft, or pass ` +
        "`allowEmptyMetadata: true` and name the empty fields in `confirmation` so the " +
        "operator approves knowingly."
    );
  }
  return draft;
};

export const commitDraftTool = defineAgentTool({
  name: ToolName.CommitDraft,
  label: "Commit draft",
  tier: WritingToolTier.Commit,
  description:
    "Apply a draft to the database as an UNPUBLISHED post (or update the post the draft is " +
    "already bound to). Waits for the operator's approval, which covers exactly the `revision` " +
    "you pass. This does NOT publish; use `set_published` for that. Refused before approval " +
    "while excerpt or description is empty for any locale, unless `allowEmptyMetadata` is set.",
  parameters: z.object({
    draftId: DraftIdSchema,
    revision: z
      .number()
      .int()
      .describe(
        "The draft's revision, as your last read or write of it reported. A draft edited since is refused."
      ),
    confirmation: z
      .string()
      .min(1)
      .describe(
        "One sentence stating what you are committing, shown to the operator in the approval prompt. " +
          "When committing with empty metadata, name the empty fields here."
      ),
    allowEmptyMetadata: z
      .boolean()
      .describe(
        "Commit even though excerpt or description is empty for some locale. The " +
          "operator sees this flag in the approval prompt."
      )
      .optional(),
  }),
  executionMode: "sequential",
  async check(params, { ports }: CheckContext<WritingToolContext>) {
    await committableDraft(ports.draft, params);
  },
  async execute(params, { ports }: ToolContext<WritingToolContext>) {
    const draft = await committableDraft(ports.draft, params);
    const metadataGaps = metadataGapsOf(draft);

    const result = await ports.content.applyDraft({
      draftId: draft.id,
      expectedHash: draft.contentHash,
      message: params.confirmation,
    });

    return {
      text:
        `${result.created ? "Created" : "Updated"} feed ${result.feedId} at slug \`${result.slug}\`, ` +
        `still unpublished.${metadataGaps.length > 0 ? `\n\nMetadata still empty — ${metadataGaps.join("; ")}.` : ""}\n\n${jsonBlock(result)}`,
      details: {
        ...result,
        draftId: draft.id,
        confirmation: params.confirmation,
        metadataGaps,
      },
    };
  },
});

export const setPublishedTool = defineAgentTool({
  name: ToolName.SetPublished,
  label: "Change published state",
  tier: WritingToolTier.Commit,
  description:
    "Publish or unpublish a post. Requires human approval. Publishing makes the post publicly " +
    "visible and triggers reading-time, search-index and embedding jobs. A draft has to be " +
    "committed first; `commit_draft` returns the post's feedId.",
  parameters: z.object({
    feedId: z
      .number()
      .int()
      .describe("The post, as `commit_draft` or `list_posts` reported it."),
    published: z.boolean().describe("`true` to publish, `false` to withdraw."),
    confirmation: z
      .string()
      .min(1)
      .describe(
        "One sentence stating which post and why, shown to the operator in the approval prompt."
      ),
  }),
  executionMode: "sequential",
  async execute(params, { ports }: ToolContext<WritingToolContext>) {
    const result = await ports.content.setPublished({
      feedId: params.feedId,
      published: params.published,
    });

    return {
      text:
        `Feed ${result.feedId} is now ${result.published ? "published" : "unpublished"}.` +
        (result.published
          ? " Indexing (reading time, search, embeddings) runs in the background."
          : ""),
      details: { ...result, confirmation: params.confirmation },
    };
  },
});
