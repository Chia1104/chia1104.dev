import "zod/compile";
import type {
  AdvanceResult,
  DurableReport,
  DurableRuntime,
  SessionRef,
} from "@chia1104/motoko-durable";
import { FatalError, getStepMetadata, RetryableError } from "workflow";

import { loadKindConfig } from "@chia/agent-host/config";
import { decryptAgentCredentials } from "@chia/agent-host/credentials";
import { AgentTaskId, resolveAgentTask } from "@chia/agent-host/tasks";
import { credentialSourceOf, recordAgentUsage } from "@chia/agent-host/usage";
import type { AgentCredentials } from "@chia/agent-runtime/models";
import { AgentErrorKind } from "@chia/agent-runtime/types";
import { connectDatabase } from "@chia/db/client";
import {
  getAgentSession,
  moveAgentSessionRunning,
  setAgentSessionTitleIfUnset,
} from "@chia/db/repos/agent";
import { AgentCredentialSource, AgentUsageSource } from "@chia/db/schema";
import { logger } from "@chia/observability/logger";
import { reportError } from "@chia/observability/report";
import type { AgentSessionStart } from "@chia/workflow-control/agent-schema";

import { agentFactory } from "../agents/factory";
import { env } from "../env";

/** Between two attempts; the store or a port that failed has this long to come back. */
const RETRY_AFTER_MS = 5_000;

/**
 * Takes the session's steps until it has none left, waits for the operator, or must sleep. Each
 * commits as it goes and is safe to take again, so a retry carries on from the last commit.
 * Runtime is imported at first use: this step is registered at boot, and the runtime carries the
 * provider stack.
 */
export const advanceAgentSessionStep = async (
  request: Omit<AgentSessionStart, "titleFrom">
): Promise<{ sleepMs?: number }> => {
  "use step";

  try {
    const next = await advanceSession(request);
    return next.kind === "sleep" ? { sleepMs: next.ms } : {};
  } catch (error) {
    if (error instanceof FatalError) throw error;
    const { sessionId } = request;
    const { attempt, maxAttempts } = getStepMetadata();
    if (attempt >= maxAttempts) {
      reportError(error, "Agent session could not be advanced", { sessionId });
      throw error;
    }
    logger.warn(
      { err: error, sessionId, attempt },
      "Agent session step failed; it is taken again"
    );
    throw new RetryableError("Agent session step failed", {
      retryAfter: RETRY_AFTER_MS,
    });
  }
};

advanceAgentSessionStep.maxRetries = 10;

type AgentEvents = typeof import("@chia/agent-runtime/events");

/** A failed model request the run or the compaction outlives is a retry, not a failure. */
const reportOf =
  (sessionId: string, { providerErrorKindOf }: AgentEvents) =>
  (report: DurableReport): void => {
    const context = { sessionId, kind: report.kind };
    if (report.kind === "request_failed") {
      const { attempt, error, gaveUp, model, purpose } = report;
      const errorKind = providerErrorKindOf(error);
      const request = { ...context, ...model, attempt, errorKind, purpose };
      if (gaveUp && errorKind === AgentErrorKind.Provider) {
        reportError(new Error(error), "Agent model request failed", request);
      } else {
        logger.warn(
          { ...request, detail: error, gaveUp },
          "Agent model request failed"
        );
      }
    } else if ("error" in report) {
      reportError(report.error, "Motoko reported a failure", context);
    } else {
      logger.warn(context, "Motoko reported a problem");
    }
  };

const takeSteps = async (
  runtime: DurableRuntime,
  ref: SessionRef
): Promise<Exclude<AdvanceResult, { kind: "continue" }>> => {
  while (true) {
    const next = await runtime.advance(ref);
    if (next.kind !== "continue") return next;
  }
};

/**
 * How the newest run ended, for the log: clients see its kind only. A run a model request ended
 * is logged with the provider's words by {@link reportOf}.
 */
const settledAs = async (
  runtime: DurableRuntime,
  { scope, sessionId: conversationId }: SessionRef,
  sessionId: string,
  { errorKindOf }: AgentEvents
): Promise<{ answered: boolean }> => {
  const events = runtime
    .get(scope.kind, scope.name)
    .session(conversationId)
    .events({ live: false });
  let end: Parameters<typeof errorKindOf>[0] | undefined;
  for await (const { event } of events) {
    if (event.type === "run:end") end = event;
  }
  const kind = end && errorKindOf(end);
  if (end && kind && end.code !== "model_error") {
    const context = { sessionId, kind, code: end.code };
    if (kind === AgentErrorKind.Internal) {
      reportError(new Error(end.error), "Agent run failed", context);
    } else {
      logger.warn({ ...context, detail: end.error }, "Agent run failed");
    }
  }
  return { answered: end?.reason === "done" };
};

const advanceSession = async ({
  compaction,
  credentials: encrypted,
  sessionId,
  stopsRunSince,
}: Omit<AgentSessionStart, "titleFrom">): Promise<
  Exclude<AdvanceResult, { kind: "continue" }>
> => {
  const db = await connectDatabase();
  // A deleted session is still driven: that is how its aborted run ends.
  const row = await getAgentSession(db, sessionId);
  if (!row) throw new FatalError(`Unknown agent session: ${sessionId}`);
  // The stopped run ended by itself, and a newer one has a driver of its own.
  if (
    stopsRunSince !== undefined &&
    row.runningSince?.toISOString() !== stopsRunSince
  ) {
    return { kind: "done" };
  }
  const definition = await agentFactory.load(row.kind);
  if (!definition) {
    throw new FatalError(`No agent kind registered as "${row.kind}".`);
  }

  const [
    { openAgentConversations },
    { admittedModels, conversationRef },
    { traceAgentRun },
    agentEvents,
    { config, defaults },
  ] = await Promise.all([
    import("@chia/agent-host/conversations"),
    import("@chia/agent-host/runtime"),
    import("@chia/agent-runtime/telemetry"),
    import("@chia/agent-runtime/events"),
    // Read per step, so an edit in the dashboard reaches the next one.
    loadKindConfig(db, definition),
  ]);
  const { openRuntime, settle } = await definition.prepareRun({
    db,
    row,
    config,
  });

  let credentials: AgentCredentials = {};
  const usageWrites: Promise<void>[] = [];
  const runtime = openRuntime({
    ...(await openAgentConversations()),
    // Decrypted when a request needs them: a key that cannot be read ends the run with an error.
    models: () => {
      credentials = decryptAgentCredentials(encrypted, env.AI_AUTH_PRIVATE_KEY);
      return admittedModels(definition, credentials, defaults);
    },
    // This process drives; what gives the session work goes through the service.
    start: () => undefined,
    autoApprove: async ({ tier }) =>
      (await getAgentSession(db, sessionId))?.autoApprove.includes(tier) ??
      false,
    onUsage: ({ model, purpose, usage }) => {
      usageWrites.push(
        recordAgentUsage(db, {
          userId: row.userId,
          sessionId,
          kind: row.kind,
          source:
            purpose === "compaction"
              ? AgentUsageSource.Compaction
              : AgentUsageSource.Turn,
          providerId: model.provider,
          modelId: model.modelId,
          credentialSource: credentialSourceOf(credentials, model.provider),
          usage,
        })
      );
    },
    onReport: reportOf(sessionId, agentEvents),
  });
  try {
    const ref = conversationRef(row);
    const next = await traceAgentRun(sessionId, row.kind, () =>
      takeSteps(runtime, ref)
    );
    const marked = row.runningSince !== null;
    await settle?.(
      next.kind === "done" && marked && !compaction
        ? await settledAs(runtime, ref, sessionId, agentEvents)
        : { answered: false }
    );
    if (next.kind !== "sleep" && marked) {
      await moveAgentSessionRunning(db, sessionId, {
        from: row.runningSince,
        to: null,
      });
    }
    return next;
  } finally {
    await runtime.close();
    await Promise.all(usageWrites);
  }
};

const SESSION_TITLE_TIMEOUT_MS = 8_000;

/**
 * Names the session from its first message, beside its first run. A title set meanwhile wins.
 * Never throws: a title is cosmetic. Uses the `session.title` task, not the session's model,
 * which may be the caller's bill.
 */
export const titleAgentSessionStep = async ({
  sessionId,
  text,
}: {
  sessionId: string;
  text: string;
}): Promise<void> => {
  "use step";

  try {
    const db = await connectDatabase();
    const row = await getAgentSession(db, sessionId);
    if (!row) return;
    const { fallbackSessionTitle, generateSessionTitle } =
      await import("@chia/agent-runtime/title");
    const task = await resolveAgentTask(db, AgentTaskId.SessionTitle);
    const generated = await generateSessionTitle({
      models: task.models,
      model: task.model,
      text,
      systemPrompt: task.systemPrompt,
      ...task.params,
      signal: AbortSignal.timeout(SESSION_TITLE_TIMEOUT_MS),
      onUsage: (usage) =>
        recordAgentUsage(db, {
          userId: row.userId,
          sessionId,
          kind: row.kind,
          source: AgentUsageSource.Title,
          credentialSource: AgentCredentialSource.House,
          ...usage,
        }),
    });
    const title = generated ?? fallbackSessionTitle(text);
    if (title) await setAgentSessionTitleIfUnset(db, sessionId, title);
  } catch (error) {
    reportError(error, "Session title could not be set", { sessionId });
  }
};
