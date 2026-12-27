import type { Usage } from "@chia1104/motoko-wire";

/** Pi's reasoning levels, from none to the most; the compiler checks them wherever a level reaches Pi. */
export const ThinkingLevel = {
  Off: "off",
  Minimal: "minimal",
  Low: "low",
  Medium: "medium",
  High: "high",
  XHigh: "xhigh",
  Max: "max",
} as const;

export type ThinkingLevel = (typeof ThinkingLevel)[keyof typeof ThinkingLevel];

/** Kind code defaults, possibly overridden by the operator's kind configuration. */
export interface AgentSessionDefaults {
  providerId: string;
  modelId: string;
  thinkingLevel?: ThinkingLevel;
  autoApprove?: string[];
}

/** What a turn runs with. The model is the session's own or, when it names none, the kind's effective default. */
export interface AgentSessionSettings {
  providerId: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  /** Tiers the operator pre-approved for the session. */
  autoApprove: string[];
}

/**
 * Why a turn failed, coarse enough for a client to pick the next step. Closed vocabulary: the
 * `code` of a failed `run:end`.
 */
export const AgentErrorKind = {
  Auth: "auth",
  Quota: "quota",
  RateLimited: "rate_limited",
  ContextOverflow: "context_overflow",
  BudgetExhausted: "budget_exhausted",
  ModelUnavailable: "model_unavailable",
  Provider: "provider",
  Internal: "internal",
} as const;

export type AgentErrorKind =
  (typeof AgentErrorKind)[keyof typeof AgentErrorKind];

/** The model that answered and what it charged. */
export interface AgentModelUsage {
  providerId: string;
  modelId: string;
  usage: Usage;
}
