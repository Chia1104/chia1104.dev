import type { ContentReadPort } from "@chia/agent-content/types";
import type {
  AgentAttachment,
  AgentAttachmentInput,
} from "@chia/agent-runtime/attachment";
import { Locale } from "@chia/db/types";
import { isEnumValue } from "@chia/utils/is";

import { buildTurnContext } from "./prompts/system.ts";

/** Quoted as a fenced block so the passage reads as the visitor's citation, not their words. */
const quoted = (text: string): string => `"""\n${text}\n"""`;

/** The published post and its translation for `locale`, or `null` when the port cannot see it. */
const readPost = async (
  content: ContentReadPort,
  feedId: number,
  localeName: string
) => {
  const locale = isEnumValue(Locale, localeName) ? localeName : undefined;
  const post = await content.getPost({ feedId, locale });
  const translation =
    post?.translations.find((entry) => entry.locale === localeName) ??
    post?.translations[0];
  return post && translation ? { post, translation } : null;
};

/**
 * What the visitor attached, for the model, and labelled for clients. Only a published post is readable:
 * the one being read, or a selection from one. The port decides what is published, so an
 * unreadable id is named and skipped.
 */
const renderAttachments = async (
  content: ContentReadPort,
  attachments: readonly AgentAttachmentInput[]
): Promise<{ text: string; attachments: AgentAttachment[] }> => {
  const rendered = await Promise.all(
    attachments.map(async (attachment) => {
      if (attachment.type === "feed") {
        const read = await readPost(content, attachment.id, attachment.locale);
        if (!read) {
          return {
            text: `- A post this agent cannot read; ignore it.`,
            label: `Post #${attachment.id}`,
          };
        }
        return {
          text:
            `- The visitor is reading the post "${read.translation.title}" (slug \`${read.post.slug}\`, ` +
            `locale ${attachment.locale}) at ${read.translation.url}. A question with no other ` +
            `subject is about this post; \`get_post\` it before answering.`,
          label: read.translation.title,
        };
      }
      if (
        attachment.type !== "selection" ||
        attachment.source.type !== "feed"
      ) {
        return {
          text: `- An attachment this agent cannot read; ignore it.`,
          label: "Attachment",
        };
      }
      const { source, text } = attachment;
      const read = await readPost(content, source.id, source.locale);
      if (!read) {
        return {
          text: `- Selected text from a post this agent cannot read; ignore it.`,
          label: "Selection",
        };
      }
      const where = source.headingPath ? `, under "${source.headingPath}"` : "";
      return {
        text:
          `- Selected in the post "${read.translation.title}" (slug \`${read.post.slug}\`, locale ${source.locale}${where}) at ${read.translation.url}:\n` +
          quoted(text),
        label: source.headingPath
          ? `${read.translation.title} · ${source.headingPath}`
          : read.translation.title,
      };
    })
  );
  return {
    text: `The visitor attached:\n${rendered.map((entry) => entry.text).join("\n")}`,
    attachments: attachments.map((attachment, index) => ({
      ...attachment,
      label: rendered[index]?.label,
    })),
  };
};

/** What the model is told with a message: the clock, and what the visitor attached. */
export const publicMessageContext = async (
  attachments: readonly AgentAttachmentInput[],
  content: ContentReadPort
): Promise<{ context: string; attachments: AgentAttachment[] }> => {
  const session = buildTurnContext({
    defaultLocale: Locale.ZhTW,
    now: new Date(),
  });
  if (attachments.length === 0) return { context: session, attachments: [] };
  const attached = await renderAttachments(content, attachments);
  return {
    context: `${session}\n\n${attached.text}`,
    attachments: attached.attachments,
  };
};
