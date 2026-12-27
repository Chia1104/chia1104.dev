import type { SubmitInput } from "@chia1104/motoko-core";

import { asJsonObject } from "@chia/utils/json";

import type { AgentAttachment } from "./attachment.ts";
import { xmlBlock } from "./prompts.ts";

export interface AgentMessageInput {
  /** What the person typed, as clients show it and the title is made from it. */
  text: string;
  /** What the model reads in place of `text`: a slash command, expanded. */
  prompt?: string;
  /** What the kind knows as the message arrives: the clock, draft state, the attachments' content. */
  context: string;
  attachments?: AgentAttachment[];
}

/**
 * The message as the session stores it. Motoko's durable runtime keeps one text per input, so
 * the context goes ahead of the words in it, and `details` holds what clients see instead. The
 * context stays with its message, which keeps every request an extension of the one before it.
 */
export const agentSubmission = (
  message: AgentMessageInput
): Pick<SubmitInput, "text" | "details"> => ({
  text: `${xmlBlock("context", message.context)}\n\n${message.prompt ?? message.text}`,
  details: asJsonObject(
    JSON.parse(
      JSON.stringify({ text: message.text, attachments: message.attachments })
    )
  ),
});
