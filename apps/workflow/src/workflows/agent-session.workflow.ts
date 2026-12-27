import "zod/compile";
import { sleep } from "workflow";
import type * as z from "zod";

import { agentSessionStartSchema } from "@chia/workflow-control/agent-schema";

import {
  advanceAgentSessionStep,
  titleAgentSessionStep,
} from "../steps/agent-session.step";

/** Long enough for a run's own driver to notice a stop; a dead one never will. */
const STALL_GRACE = "3s";

/**
 * Drives one session until it has nothing left to do or waits for the operator, whose decision
 * starts another of these. The conversation is Motoko's, in Postgres; this run only takes its
 * steps. Two runs of one session commit no step twice, but may send one request twice.
 *
 * Runs in a sandboxed VM: no Node built-ins, no native `fetch`, no `Date.now()`.
 * The exported name is the run's identity in the workflow backend; keep it stable.
 */
export const agentSessionWorkflow = async (
  request: z.input<typeof agentSessionStartSchema>
) => {
  "use workflow";

  const { titleFrom, ...session } = agentSessionStartSchema.parse(request);
  const { sessionId } = session;
  const titled =
    titleFrom === undefined
      ? undefined
      : titleAgentSessionStep({ sessionId, text: titleFrom });

  if (session.stalledSince !== undefined) await sleep(STALL_GRACE);
  while (true) {
    const { sleepMs } = await advanceAgentSessionStep(session);
    if (sleepMs === undefined) break;
    await sleep(`${sleepMs}ms`);
  }
  await titled;
  return { sessionId };
};
