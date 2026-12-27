import { randomUUID } from "node:crypto";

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
 * message and in every later request; no client is shown it. Its tags end in a suffix of their
 * own, because the context may quote text from outside, which could otherwise close or forge one.
 */
export const agentSubmission = (
  message: AgentMessageInput
): Pick<SubmitInput, "text" | "context" | "details"> => {
  const suffix = randomUUID().slice(0, 8);
  return {
    text: message.text,
    context: [
      xmlBlock(`context-${suffix}`, message.context),
      ...(message.prompt
        ? [xmlBlock(`command-${suffix}`, message.prompt)]
        : []),
    ].join("\n\n"),
    details: asJsonObject(
      JSON.parse(JSON.stringify({ attachments: message.attachments }))
    ),
  };
};
