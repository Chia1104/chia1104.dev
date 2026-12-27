import * as z from "zod";

/** Bounds a selection so a guest cannot ship a whole post as one prompt. */
export const SELECTION_TEXT_MAX_CHARS = 4000;

/**
 * Where selected text came from, precise enough for the kind to find it again: a draft by
 * line range for the editor, a published post by heading trail for the reader.
 */
export const agentSelectionSourceSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("draft"),
    id: z.number().int(),
    locale: z.string().min(1),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
  }),
  z.object({
    type: z.literal("feed"),
    id: z.number().int(),
    locale: z.string().min(1),
    /** Heading trail as `search_posts` reports it, e.g. `"Setup > Install"`. */
    headingPath: z.string().max(400).optional(),
  }),
]);

/**
 * What a message hands the agent beside the text: a record by reference (a draft the operator
 * has open, the published post the visitor is reading, or a reader report to act on), or text
 * selected on screen with its source. Which of these a kind admits is that kind's policy.
 */
export const agentAttachmentInputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("draft"), id: z.number().int() }),
  z.object({
    type: z.literal("feed"),
    id: z.number().int(),
    locale: z.string().min(1),
  }),
  z.object({
    type: z.literal("selection"),
    text: z.string().min(1).max(SELECTION_TEXT_MAX_CHARS),
    source: agentSelectionSourceSchema,
  }),
  z.object({ type: z.literal("report"), id: z.number().int() }),
]);

const label = { label: z.string().optional() };

/** The input with the label the kind filled for clients. */
export const agentAttachmentSchema = z.discriminatedUnion("type", [
  agentAttachmentInputSchema.options[0].extend(label),
  agentAttachmentInputSchema.options[1].extend(label),
  agentAttachmentInputSchema.options[2].extend(label),
  agentAttachmentInputSchema.options[3].extend(label),
]);

export type AgentAttachmentInput = z.infer<typeof agentAttachmentInputSchema>;
export type AgentAttachment = z.infer<typeof agentAttachmentSchema>;

/** What clients show of a message; the model reads the submitted text, which holds more. */
export const agentMessageDetailsSchema = z.object({
  /** What the person typed. */
  text: z.string(),
  attachments: z.array(agentAttachmentSchema).optional(),
});

export type AgentMessageDetails = z.infer<typeof agentMessageDetailsSchema>;
