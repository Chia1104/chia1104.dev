import type { AgentAttachmentInput } from "@chia/agent-runtime/attachment";
import { GUARD_THRESHOLD } from "@chia/ai/guard/provider";
import type { GuardProvider } from "@chia/ai/guard/provider";
import { logger } from "@chia/observability/logger";

/** Measured calls end within 1.6 s; past this the guard is the outage, not the visitor. */
const SCREEN_TIMEOUT_MS = 3_000;
/** A refused message is not stored, so the log keeps enough of it to become an eval case. */
const LOGGED_TEXT_CHARS = 500;

export interface ScreenedMessage {
  text: string;
  attachments?: readonly AgentAttachmentInput[];
}

/** A selection comes from the client, heading included, so it is the visitor's input like the message. */
const typedText = (message: ScreenedMessage): string =>
  [
    ...(message.attachments ?? []).flatMap((attachment) =>
      attachment.type === "selection"
        ? [
            ...(attachment.source.type === "feed" &&
            attachment.source.headingPath
              ? [attachment.source.headingPath]
              : []),
            attachment.text,
          ]
        : []
    ),
    message.text,
  ].join("\n\n");

/**
 * Whether the guard lets a message through: `false` for one it grades as an injection attempt or
 * an inappropriate request.
 * Fails open: a guard that errors or times out lets the message through, since the kind holds
 * nothing but published content and the quota still bounds what a visitor can spend.
 */
export const createMessageScreen =
  (guard: GuardProvider) =>
  async (message: ScreenedMessage): Promise<boolean> => {
    const text = typedText(message);
    try {
      const verdict = await guard.checkMessage(text, {
        signal: AbortSignal.timeout(SCREEN_TIMEOUT_MS),
      });
      const flagged = (["injection", "inappropriate"] as const).filter(
        (key) => verdict[key] >= GUARD_THRESHOLD
      );
      if (flagged.length === 0) return true;
      logger.warn(
        {
          guard: guard.id,
          flagged,
          verdict,
          text: text.slice(0, LOGGED_TEXT_CHARS),
        },
        "Guard refused a message"
      );
      return false;
    } catch (error) {
      logger.warn(
        { err: error, guard: guard.id },
        "Guard failed; message let through"
      );
      return true;
    }
  };
