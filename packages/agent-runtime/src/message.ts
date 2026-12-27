import type { SubmitInput } from "@chia1104/motoko-core";

import { asJsonObject } from "@chia/utils/json";

import type { AgentAttachment } from "./attachment.ts";
import { xmlBlock } from "./prompts.ts";

export interface AgentMessageInput {
  /** What the person typed, as clients show it and the title is made from it. */
  text: string;
  /** What the slash command in `text` asks for, expanded for the model. */
  prompt?: string;
  /** What the kind knows as the message arrives: the clock, draft state, the attachments' content. */
  context: string;
  attachments?: AgentAttachment[];
}

/**
 * The message as the session stores it. The model reads `context` after the words, with this
 * message and in every later request; no client is shown it.
 */
export const agentSubmission = (
  message: AgentMessageInput
): Pick<SubmitInput, "text" | "context" | "details"> => ({
  text: message.text,
  context: [
    xmlBlock("context", message.context),
    ...(message.prompt ? [xmlBlock("command", message.prompt)] : []),
  ].join("\n\n"),
  details: asJsonObject(
    JSON.parse(JSON.stringify({ attachments: message.attachments }))
  ),
});
