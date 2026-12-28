import { publicEvent } from "@chia1104/motoko-wire";
import type { MotokoEvent } from "@chia1104/motoko-wire";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai";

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

/** What a provider's own words say went wrong with a model request. */
export const providerErrorKindOf = (error: string): AgentErrorKind => {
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
      return providerErrorKindOf(end.error ?? "");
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

/**
 * An event as a client may see it: Motoko's words in place of a provider's, a tool's or the
 * host's, a failed run's {@link AgentErrorKind} as its `code`, and tool details clipped.
 */
export const presentEvent = (event: MotokoEvent): MotokoEvent => {
  switch (event.type) {
    case "tool:end":
      return publicEvent(
        event.details === undefined
          ? event
          : { ...event, details: clipDetails(event.details) }
      );
    case "run:end":
      return publicEvent({ ...event, code: errorKindOf(event) ?? event.code });
    default:
      return publicEvent(event);
  }
};
