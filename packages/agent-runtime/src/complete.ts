import { totalsOf } from "@chia1104/motoko-core";
import { contentText } from "@earendil-works/pi-ai";
import type { Api, Model, Models } from "@earendil-works/pi-ai";

import { logger } from "@chia/observability/logger";

import type { AgentModelUsage } from "./types.ts";

/**
 * One-shot text completion for side jobs that must never fail the work they ride alongside.
 * Every failure path resolves `null`: provider error, abort, empty reply.
 */

export interface CompleteTextOptions {
  /** Only the one-shot call is needed; a credential-free `createAgentModels()` satisfies this. */
  models: Pick<Models, "completeSimple">;
  model: Model<Api>;
  systemPrompt: string;
  text: string;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  /** What the call was billed, whatever it replied; an aborted stream is still charged for. */
  onUsage?: (usage: AgentModelUsage) => void | Promise<void>;
}

export const completeText = async ({
  models,
  model,
  systemPrompt,
  text,
  maxTokens = 1024,
  temperature = 0.2,
  signal,
  onUsage,
}: CompleteTextOptions): Promise<string | null> => {
  try {
    const reply = await models.completeSimple(
      model,
      {
        systemPrompt,
        messages: [{ role: "user", content: text, timestamp: Date.now() }],
      },
      { maxTokens, temperature, signal }
    );
    await onUsage?.({
      providerId: reply.provider,
      modelId: reply.model,
      usage: totalsOf(reply.usage),
    });
    if (reply.stopReason === "error") {
      logger.warn(
        { model: model.id, detail: reply.errorMessage },
        "Completion request failed"
      );
      return null;
    }
    if (reply.stopReason === "aborted") return null;
    const out = contentText(reply.content).trim();
    return out.length > 0 ? out : null;
  } catch (error) {
    logger.warn({ err: error, model: model.id }, "Completion request failed");
    return null;
  }
};
