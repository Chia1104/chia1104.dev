import type { MotokoEvent } from "@chia1104/motoko-wire";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai";

import { agentMessageDetailsSchema } from "./attachment.ts";
import { clipDetails } from "./clip.ts";
import { AgentErrorKind } from "./types.ts";

type RunEnd = Extract<MotokoEvent, { type: "run:end" }>;

// Quota is tested before rate limiting: an OpenAI quota message is a 429 too.
const QUOTA =
  /insufficient_quota|quota exceeded|out of budget|billing|usage limit|credit/i;
const AUTH =
  /\b40[13]\b|invalid.?api.?key|incorrect api key|invalid x-api-key|authentication|unauthori[sz]ed|permission.?denied/i;
const RATE_LIMITED =
  /\b429\b|rate.?limit|too many requests|overloaded|resource.?exhausted/i;

const overflowed = (errorMessage: string): boolean => {
  const message: Pick<AssistantMessage, "stopReason" | "errorMessage"> = {
    stopReason: "error",
    errorMessage,
  };
  // SAFETY: without a context window, pi reads only the stop reason and the error of the message.
  return isContextOverflow(message as AssistantMessage);
};

const kindOfProviderError = (error: string): AgentErrorKind => {
  if (overflowed(error)) return AgentErrorKind.ContextOverflow;
  if (QUOTA.test(error)) return AgentErrorKind.Quota;
  if (AUTH.test(error)) return AgentErrorKind.Auth;
  if (RATE_LIMITED.test(error)) return AgentErrorKind.RateLimited;
  return AgentErrorKind.Provider;
};

/** Why a run ended without an answer; `undefined` when it answered, was stopped, or had nothing to answer. */
export const errorKindOf = (end: RunEnd): AgentErrorKind | undefined => {
  if (end.reason === "done" || end.reason === "aborted") return undefined;
  switch (end.code) {
    case "nothing_to_answer":
      return undefined;
    case "model_error":
      return kindOfProviderError(end.error ?? "");
    case "no_model":
      return AgentErrorKind.ModelUnavailable;
    case "no_credentials":
      return AgentErrorKind.Auth;
    case "turn_limit":
    case "time_limit":
      return AgentErrorKind.BudgetExhausted;
    default:
      return AgentErrorKind.Internal;
  }
};

/** What the person typed, in place of the text the model reads. */
const shownText = <T extends { text: string; details?: unknown }>(
  input: T
): T => {
  const details = agentMessageDetailsSchema.safeParse(input.details).data;
  return details ? { ...input, text: details.text } : input;
};

/**
 * An event as a client may see it. Errors leave as a classified kind in `code`: the provider's,
 * the host's and a tool's own words stay on the server, and so does the context a message
 * carried for the model.
 */
export const presentEvent = (event: MotokoEvent): MotokoEvent => {
  switch (event.type) {
    case "user":
      return shownText(event);
    case "queue":
      return { ...event, items: event.items.map(shownText) };
    case "assistant:end": {
      const { error: _error, ...shown } = event;
      return shown;
    }
    case "tool:end": {
      const { error: _error, details, ...shown } = event;
      return details === undefined
        ? shown
        : { ...shown, details: clipDetails(details) };
    }
    case "retry:wait":
      return { ...event, error: "" };
    case "compaction:end":
      return event.error === undefined ? event : { ...event, error: "" };
    case "run:end": {
      const { error: _error, ...shown } = event;
      return { ...shown, code: errorKindOf(event) ?? event.code };
    }
    default:
      return event;
  }
};
