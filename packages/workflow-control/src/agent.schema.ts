import * as z from "zod";

import type { KeyId } from "@chia/ai/provider";

/**
 * What crosses the service/workflow boundary for an agent session. Zod only: the oRPC contracts
 * reach this module, and through them the browser, so nothing here may import the workflow SDK.
 */

/**
 * Caller-supplied keys, still encrypted, one per `KeyId`.
 *
 * RSA ciphertext from `encodeApiKey`; decrypted only inside the session step
 * with `AI_AUTH_PRIVATE_KEY`. The workflow backend journals everything that
 * crosses this boundary, so plaintext here would be a secret at rest.
 * Absent means the session runs on the house gateway account.
 */
export const encryptedAgentCredentialsSchema = z.object({
  openai: z.string().optional(),
  anthropic: z.string().optional(),
  gateway: z.string().optional(),
}) satisfies z.ZodType<Partial<Record<KeyId, string>>>;

export type EncryptedAgentCredentials = z.infer<
  typeof encryptedAgentCredentialsSchema
>;

/** Drives a session's work in Motoko until it has none left. */
export const agentSessionStartSchema = z.object({
  /** The `agent.session` id; the row names the conversation. */
  sessionId: z.string(),
  /** The keys the caller sent with what gave the session work. */
  credentials: encryptedAgentCredentialsSchema.optional(),
  /** The session's first message, for a session that has no title yet. */
  titleFrom: z.string().optional(),
  /** The work is a compaction between runs, so no run ends with it. */
  compaction: z.boolean().optional(),
  /**
   * Set by a stop, to the running mark of the run it stops. That run has a driver, which ends it
   * and keeps what was streamed; this one takes over only if the mark is still there after a while.
   */
  stalledSince: z.iso.datetime().optional(),
});

export type AgentSessionStart = z.infer<typeof agentSessionStartSchema>;
