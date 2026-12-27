import type { LiveChannel, LiveNotice } from "@chia1104/motoko-durable";
import { motokoEventSchema } from "@chia1104/motoko-wire";
import * as z from "zod";

import { listenChannel } from "@chia/db/listen";
import { logger } from "@chia/observability/logger";
import { reportError } from "@chia/observability/report";

const AGENT_LIVE_CHANNEL = "agent_live";

/** Postgres refuses a NOTIFY payload of 8000 bytes or more. */
const MAX_PAYLOAD_BYTES = 7_900;

const messageSchema = z.object({
  topic: z.string(),
  notice: z.discriminatedUnion("type", [
    z.object({ type: z.literal("changed") }),
    z.object({
      type: z.literal("live"),
      head: z.number(),
      event: motokoEventSchema,
    }),
  ]),
});
const payloadSchema = z.array(messageSchema);

interface Notifier {
  query(text: string, values: string[]): Promise<{ rowCount: number | null }>;
}

export interface PostgresLiveChannel extends LiveChannel {
  /** Hears every process's notices, this one's included, until `signal` fires. */
  listen(url: string, signal: AbortSignal): void;
}

/**
 * Carries a session's live events between the processes that serve it, over Postgres
 * NOTIFY. One query is in flight at a time, so deltas arrive in the order they streamed, and
 * what is published meanwhile goes out together in the next one.
 */
export const createPostgresLiveChannel = (
  notifier: Notifier
): PostgresLiveChannel => {
  const listeners = new Map<string, Set<(notice: LiveNotice) => void>>();
  let waiting: string[] = [];
  let sending: Promise<void> | undefined;

  const send = async () => {
    try {
      while (waiting.length > 0) {
        let size = 2;
        const batch: string[] = [];
        for (const message of waiting) {
          size += Buffer.byteLength(message) + 1;
          if (batch.length > 0 && size > MAX_PAYLOAD_BYTES) break;
          batch.push(message);
        }
        waiting = waiting.slice(batch.length);
        await notifier.query("select pg_notify($1, $2)", [
          AGENT_LIVE_CHANNEL,
          `[${batch.join(",")}]`,
        ]);
      }
    } finally {
      sending = undefined;
    }
  };

  const deliver = (topic: string, notice: LiveNotice) => {
    for (const listener of listeners.get(topic) ?? []) listener(notice);
  };

  return {
    publish(topic, notice) {
      const message = JSON.stringify({ topic, notice });
      // Only a live event outgrows the payload, and the commit that follows it carries the same.
      if (Buffer.byteLength(message) + 2 > MAX_PAYLOAD_BYTES) return;
      waiting.push(message);
      sending ??= send();
      return sending;
    },

    subscribe(topic, listener) {
      const held = listeners.get(topic) ?? new Set();
      held.add(listener);
      listeners.set(topic, held);
      return () => {
        held.delete(listener);
        if (held.size === 0) listeners.delete(topic);
      };
    },

    listen(url, signal) {
      listenChannel(
        url,
        AGENT_LIVE_CHANNEL,
        (payload) => {
          let messages: z.infer<typeof payloadSchema>;
          try {
            messages = payloadSchema.parse(JSON.parse(payload));
          } catch (error) {
            logger.warn({ err: error }, "Ignoring a malformed agent notice");
            return;
          }
          for (const { topic, notice } of messages) deliver(topic, notice);
        },
        {
          signal,
          onError: (error) =>
            reportError(error, "Agent live channel lost its connection"),
          // Notices sent while the connection was down are gone; every reader reads the store.
          onConnect: () => {
            for (const topic of listeners.keys()) {
              deliver(topic, { type: "changed" });
            }
          },
        }
      );
    },
  };
};
