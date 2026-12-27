import type {
  AppToolDefinition,
  CheckContext,
  Schema,
  SchemaOutput,
  ToolContext,
} from "@chia1104/motoko-core";
import { defineTool } from "@chia1104/motoko-core";

import { logger } from "@chia/observability/logger";
import { asJsonValue } from "@chia/utils/json";

import { traceToolCall } from "./telemetry.ts";

/** Fenced JSON for the model. Tools return prose + JSON so the model gets an explicit framing sentence. */
export const jsonBlock = <TValue>(value: TValue): string =>
  `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;

/** Truncates with an explicit marker so the model knows it saw a prefix and can ask for more. */
export const truncate = (text: string, maxChars: number) => {
  if (text.length <= maxChars) return { text, truncated: false } as const;
  return {
    text: `${text.slice(0, maxChars)}\n\n… [truncated ${text.length - maxChars} more characters]`,
    truncated: true,
  } as const;
};

/** What the host puts beside a kind's ports for one run. */
export interface AgentRunPorts {
  /** Throws once the run used up its tool calls, so the model answers from what it has. */
  admitCall?: () => void;
}

/** The soft limit on a run's tool calls; the session's `maxTurns` ends a run that calls on past it. */
export const limitToolCalls = (max: number) => {
  let calls = 0;
  return () => {
    calls += 1;
    if (calls <= max) return;
    throw new Error(
      `This turn's tool budget (${max} calls) is used up. Do not call any more tools. ` +
        "Answer now from what you already have, and say what you could not finish."
    );
  };
};

export interface AgentToolSpec<
  Ports extends AgentRunPorts,
  Params extends Schema,
> {
  name: string;
  description: string;
  /** What clients show for a call. */
  label: string;
  /** The agent's policy decides from the tier whether a call needs approval. */
  tier: string;
  /**
   * An optional parameter is offered to the model as nullable, and a `null` it sends is dropped
   * before parsing: a model that fills every field otherwise invents a value.
   */
  parameters: Params;
  /**
   * `safe` runs the call again after a crash cut it off; the model is told of any other.
   * @default "unsafe"
   */
  replay?: "safe";
  /**
   * `sequential` runs the reply's calls in order: for a tool whose effect a later call depends on.
   * @default "parallel"
   */
  executionMode?: "sequential";
  /** Refuses a call by throwing, before the operator is asked about it. */
  check?(
    args: SchemaOutput<Params>,
    context: CheckContext<Ports>
  ): Promise<void>;
  /** `text` is what the model reads, `details` what clients render. Throwing hands the model an error. */
  execute(
    args: SchemaOutput<Params>,
    context: ToolContext<Ports>
  ): Promise<{ text: string; details?: unknown }>;
}

/** `undefined` fields are left out, as JSON leaves them. */
const jsonDetails = <TDetails>(details: TDetails) =>
  details === undefined
    ? undefined
    : asJsonValue(JSON.parse(JSON.stringify(details)));

/**
 * A tool as Motoko runs it, with each call in a span and its details stored as JSON. A call that
 * throws is logged here, the only record of what threw: the model reads the message, and its
 * input is as likely the cause as ours.
 */
export const defineAgentTool = <
  Ports extends AgentRunPorts,
  Params extends Schema,
>({
  check,
  ...spec
}: AgentToolSpec<Ports, Params>): AppToolDefinition<Ports> =>
  defineTool({
    ...spec,
    ...(check && {
      async check(args: SchemaOutput<Params>, context: CheckContext<Ports>) {
        await check(args, context);
        return undefined;
      },
    }),
    execute: (args, context: ToolContext<Ports>) =>
      traceToolCall(spec.name, context.toolCallId, async () => {
        try {
          context.ports.admitCall?.();
          const result = await spec.execute(args, context);
          const details = jsonDetails(result.details);
          return {
            text: result.text,
            ...(details !== undefined && { details }),
          };
        } catch (error) {
          logger.warn(
            {
              err: error,
              session: context.scope.name,
              tool: spec.name,
              toolCallId: context.toolCallId,
            },
            "Tool call failed"
          );
          throw error;
        }
      }),
  });
