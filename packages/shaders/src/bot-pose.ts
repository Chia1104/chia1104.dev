/** What the bot acts out. */
export const BotPose = {
  Idle: "idle",
  Thinking: "thinking",
  Searching: "searching",
  Working: "working",
  Writing: "writing",
  /** Waving for the reader's attention. */
  Waiting: "waiting",
  /** A hop and a victory sign, then the idle pose. */
  Done: "done",
  Failed: "failed",
} as const;

export type BotPose = (typeof BotPose)[keyof typeof BotPose];
