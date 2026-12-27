import { onTestFinished } from "vitest";

import type { CallerTier } from "@chia/auth/tier";
import type { DB } from "@chia/db/client";
import type { AgentSession } from "@chia/db/schema";
import type { ServiceContext } from "@chia/service-kit/context";
import { serviceContextOf } from "@chia/test/context";
import {
  scriptedRuntimeOptions,
  sessionEvents,
} from "@chia/test/fixtures/agent";

import type { AgentKindCaller, AgentPreparedRun } from "../src/kind";

export const db =
  /* SAFETY: every suite mocks the repositories it reaches, so nothing reads the handle. */ {} as DB;

export const callerOf = (
  tier: CallerTier,
  userId: string
): AgentKindCaller => ({
  tier,
  userId,
  adminId: "author",
  context: serviceContextOf<ServiceContext>({ db }),
});

export const sessionRowOf = (
  overrides: Partial<AgentSession> = {}
): AgentSession => ({
  id: "session-1",
  kind: "writing",
  userId: "author",
  title: null,
  providerId: null,
  modelId: null,
  thinkingLevel: "off",
  autoApprove: [],
  instance: "session-1",
  conversationId: "conversation-1",
  runningSince: null,
  forkedFromSessionId: null,
  createdAt: new Date("2026-09-05T00:00:00Z"),
  updatedAt: new Date("2026-09-05T00:00:00Z"),
  deletedAt: null,
  ...overrides,
});

/** Runs one message through what a kind prepared, on a scripted model with every call approved, and returns what happened. */
export const runPrepared = async (
  prepared: AgentPreparedRun,
  kind: string,
  responses: Parameters<
    ReturnType<typeof scriptedRuntimeOptions>["faux"]["setResponses"]
  >[0]
) => {
  const { faux, options } = scriptedRuntimeOptions();
  faux.setResponses(responses);
  const runtime = prepared.openRuntime({
    ...options,
    autoApprove: () => true,
  });
  onTestFinished(() => runtime.close());
  const instance = runtime.get(kind, "session-1");
  const session = instance.session((await instance.createSession()).id);
  const { submissionId } = await session.submit({ text: "Go", requestId: "1" });
  await session.wait(submissionId);
  return sessionEvents(session);
};
