import type { AgentDefinition, ToolSelection } from "@chia1104/motoko-core";
import type { DurableRuntime } from "@chia1104/motoko-durable";
import type * as z from "zod";

import type { PostFeedType } from "@chia/agent-content/types";
import type { AgentAttachmentInput } from "@chia/agent-runtime/attachment";
import type { AgentMessageInput } from "@chia/agent-runtime/message";
import type {
  AgentModelAccess,
  AgentModelInfo,
  AgentModelRef,
} from "@chia/agent-runtime/models";
import type { AgentSessionDefaults } from "@chia/agent-runtime/types";
import type { CallerTier } from "@chia/auth/tier";
import type { DB } from "@chia/db/client";
import type { AgentSession } from "@chia/db/schema";
import type { Locale } from "@chia/db/types";
import type { ServiceContext } from "@chia/service-kit/context";
import type { Caller } from "@chia/service-kit/policies/caller.policy";

import type { AgentRunLimits, AgentRuntimeOptions } from "./runtime";

/**
 * What one agent kind contributes to the host, in either process: {@link AgentKindAdmitter}
 * adds what the API process does with a message, {@link AgentKindExecutor} what the workflow
 * runs. `defaults` and `config` are the code's values; the operator overrides them in
 * `agent.kind_config`.
 */
export interface AgentKindDefinition<TState, TConfig extends object> {
  readonly kind: string;
  readonly label: string;
  readonly description: string;
  /**
   * Lowest {@link CallerTier} allowed to touch this kind. Never below `Guest`: sessions are
   * owned by a user, so an anonymous or API-key caller has no owner. Restated eagerly on
   * {@link AgentKindEntry}, which the guards read before the definition is loaded.
   */
  readonly minTier: CallerTier;
  readonly defaults: AgentSessionDefaults;
  /** The agent without a run's instructions: its tools, their tiers and which need approval. */
  readonly agent: AgentDefinition;
  readonly limits: AgentRunLimits;
  /**
   * `access` is which keys the caller holds; `house` is the kind's effective default model,
   * the one the house pays for when the caller holds none.
   */
  readonly models: {
    /** Throws `UnknownAgentModelError` when the kind does not admit the pair for this caller or it does not exist. */
    assert(
      ref: AgentModelRef,
      access: AgentModelAccess,
      house: AgentModelRef
    ): void;
    list(access: AgentModelAccess, house: AgentModelRef): AgentModelInfo[];
  };
  readonly config: AgentKindConfigDefinition<TConfig>;
  readonly commands: AgentKindCapabilities["commands"];
  readonly skills: AgentKindCapabilities["skills"];
  readonly state: AgentKindState<TState>;
}

/**
 * Operator preferences the dashboard may change without a deploy. Tool tiers, approval,
 * run limits and the model allowlist stay in code. `schema` is sent to the dashboard as JSON
 * Schema, so a new field needs no contract change.
 */
export interface AgentKindConfigDefinition<TConfig extends object> {
  readonly schema: z.ZodType<TConfig>;
  readonly defaults: TConfig;
}

export interface AgentKindCapabilities {
  tools: {
    name: string;
    label: string;
    tier: string;
    description: string;
  }[];
  commands: { name: string; description: string; argumentHint?: string }[];
  skills: { name: string; description: string }[];
}

export const capabilitiesOf = ({
  agent,
  commands,
  skills,
}: Pick<
  AgentKindDefinition<unknown, object>,
  "agent" | "commands" | "skills"
>): AgentKindCapabilities => ({
  tools: agent.tools.map(({ name, label, tier, description }) => ({
    name,
    label,
    tier,
    description,
  })),
  commands,
  skills,
});

export interface AgentKindCaller extends Caller {
  userId: string;
  context: ServiceContext;
}

export interface AgentCreateSessionInput {
  title?: string;
  model?: AgentModelRef;
  thinkingLevel?: string;
  autoApprove?: string[];
}

/** A shared draft the writing agent works on, as the contract's `drafts` field carries it. */
export interface AgentDraftPayload {
  id: number;
  feedId: number | null;
  revision: number;
  contentHash: string;
  appliedRevisionId: number | null;
  appliedHash: string | null;
  slug: string | null;
  type: PostFeedType;
  defaultLocale: Locale;
  mainImage: string | null;
  translations: Partial<
    Record<
      Locale,
      {
        title: string | null;
        excerpt: string | null;
        description: string | null;
        content: string | null;
      }
    >
  >;
  createdAt: string;
  updatedAt: string;
}

/**
 * The kind's 1:1 extension row. `create` runs after the `agent.session` row exists and is
 * compensated by deleting that row if it throws; `load` returning `null` makes the session
 * invisible, so a half-created session can never be opened.
 */
export interface AgentKindState<TState> {
  create(
    caller: AgentKindCaller,
    db: DB,
    sessionId: string,
    input: AgentCreateSessionInput
  ): Promise<void>;
  load(db: DB, sessionId: string): Promise<TState | null>;
  /**
   * Copies the kind's state of `sourceSessionId` onto the freshly forked `sessionId`. State
   * is copied as it stands now: it is not versioned against the conversation, so a fork from an
   * earlier message still carries the current draft. Compensated like `create` when it throws.
   */
  fork(db: DB, sourceSessionId: string, sessionId: string): Promise<void>;
  /**
   * Kind-owned fields of the session detail. The contract still carries the writing agent's
   * `drafts`; a kind with nothing to add returns `{}`.
   */
  detail(
    db: DB,
    sessionId: string,
    state: TState
  ): Promise<{ drafts?: AgentDraftPayload[]; state?: unknown }>;
}

/** A message on its way into a session, once the caller may send it. */
export interface AgentAdmissionContext<TState, TConfig extends object> {
  caller: AgentKindCaller;
  db: DB;
  row: AgentSession;
  state: TState;
  config: TConfig;
  text: string;
  /** One of the kind's {@link AgentKindCapabilities.commands}, checked by the host. */
  command?: { name: string; args: readonly string[] };
  attachments: readonly AgentAttachmentInput[];
}

export interface AgentAdmission {
  message: AgentMessageInput;
  /** The tools the session may use from this message on; the agent's when absent. */
  tools?: ToolSelection;
  /** Runs once the session took the message, for what the kind records about it. */
  delivered?(): Promise<void>;
}

/** A kind as the API process serves it. */
export interface AgentKindAdmitter<
  TState,
  TConfig extends object,
> extends AgentKindDefinition<TState, TConfig> {
  /**
   * Turns what the caller sent into what the model reads. Refuses an attachment the kind does
   * not take or the caller does not own, and a message its guard flags.
   */
  admit(
    context: AgentAdmissionContext<TState, TConfig>
  ): Promise<AgentAdmission>;
}

/** What a step of the workflow has resolved before the kind prepares it. */
export interface AgentRunContext<TConfig extends object> {
  db: DB;
  row: AgentSession;
  config: TConfig;
}

export interface AgentPreparedRun {
  openRuntime(options: AgentRuntimeOptions): DurableRuntime;
  /**
   * Runs once the step stopped, for the run's bookkeeping. `answered` is set when the run ended
   * with an answer rather than failing, being stopped or waiting for the operator.
   */
  settle?(outcome: { answered: boolean }): Promise<void>;
}

/** A kind as the workflow executes it. */
export interface AgentKindExecutor<
  TState,
  TConfig extends object,
> extends AgentKindDefinition<TState, TConfig> {
  prepareRun(context: AgentRunContext<TConfig>): Promise<AgentPreparedRun>;
}

/**
 * A host's binding for one kind. `minTier` is eager because the guards read it before any
 * definition is loaded; `load` is a dynamic import because the definition pulls the domain
 * package and the provider stack, which must stay out of the boot path.
 */
export interface AgentKindEntry {
  readonly minTier: CallerTier;
  load(): Promise<AgentKindAdmitter<unknown, object>>;
}

/** Refuses a definition whose discriminator drifted from the key it was registered under. */
export const assertAgentKind = <
  TDefinition extends AgentKindDefinition<unknown, object>,
>(
  kind: string,
  definition: TDefinition
): TDefinition => {
  if (definition.kind !== kind) {
    throw new Error(
      `Agent kind "${kind}" loaded a definition for "${definition.kind}".`
    );
  }
  return definition;
};
