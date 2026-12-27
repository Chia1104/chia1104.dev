import type { InstanceSnapshot, SessionSnapshot } from "@chia1104/motoko-core";
import { nothingSpent } from "@chia1104/motoko-core";
import type { MotokoEvent } from "@chia1104/motoko-wire";

type History = SessionSnapshot["history"];

const isMessage = (type: string) => type === "user" || type === "assistant";

/**
 * The part of a history to carry on from `messageId`: everything before a user message, so it
 * can be asked again, or everything up to a reply with its calls' results. `undefined` when the
 * session holds no such message. A snapshot names no messages, so the position comes from the
 * session's `events`, which show the same messages in the same order.
 */
export const historyUpTo = (
  history: History,
  events: readonly MotokoEvent[],
  messageId: string
): History | undefined => {
  const position = events
    .flatMap((event) =>
      event.type === "user" || event.type === "assistant:end"
        ? [event.messageId]
        : []
    )
    .indexOf(messageId);
  if (position === -1) return undefined;

  let seen = 0;
  const index = history.findIndex(
    ({ type }) => isMessage(type) && seen++ === position
  );
  const entry = history[index];
  if (!entry) return undefined;
  if (entry.type === "user") return history.slice(0, index);

  const next = history.findIndex(
    ({ type }, at) =>
      at > index && (isMessage(type) || type === "continue" || type === "end")
  );
  const kept = history.slice(0, next === -1 ? undefined : next);
  // A snapshot holds settled sessions only, so a run cut short ends where it is cut.
  return [
    ...kept,
    {
      type: "end",
      reason: "done",
      at: entry.type === "assistant" ? entry.message.timestamp : 0,
    },
  ];
};

/** A one-session snapshot that carries on from `history`; `spent` is what it counts as its own. */
export const branchSnapshot = (
  snapshot: InstanceSnapshot,
  session: SessionSnapshot,
  history: History,
  spent = nothingSpent()
): InstanceSnapshot => ({
  ...snapshot,
  sessions: [
    {
      ...session,
      requestId: undefined,
      history,
      submissions: [],
      ownUsage: spent,
    },
  ],
});
