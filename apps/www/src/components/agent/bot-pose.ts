import { orbStateOf } from "@chia/agent-elements/orb-state";
import type { OrbState } from "@chia/agent-elements/orb-state";
import { AgentStatus, statusOf } from "@chia/agent-elements/store";
import type { AgentSessionState } from "@chia/agent-elements/store";
import { BotPose } from "@chia/shaders/bot-pose";

const POSE_BY_ORB = {
  solving: BotPose.Thinking,
  listening: BotPose.Thinking,
  searching: BotPose.Searching,
  connecting: BotPose.Searching,
  working: BotPose.Working,
  weaving: BotPose.Working,
  shaping: BotPose.Working,
  composing: BotPose.Writing,
  breathing: BotPose.Waiting,
} satisfies Record<OrbState, BotPose>;

/** What the bot acts out for a session: the live end of the conversation, or how the last run ended. */
export const botPoseOf = (state: AgentSessionState): BotPose => {
  const { items } = state.view;
  switch (statusOf(state)) {
    case AgentStatus.Running: {
      const live = state.pendingPrompt === null ? orbStateOf(items) : null;
      return live ? POSE_BY_ORB[live] : BotPose.Thinking;
    }
    case AgentStatus.AwaitingApproval:
      return BotPose.Waiting;
    case AgentStatus.Error:
      return BotPose.Failed;
    case AgentStatus.Idle:
      if (state.failure !== null) return BotPose.Failed;
      return items.at(-1)?.kind === "assistant" ? BotPose.Done : BotPose.Idle;
  }
};
