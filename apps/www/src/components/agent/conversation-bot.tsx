"use client";

import { useEffect } from "react";

import { useAgentLabels } from "@chia/agent-elements/labels-context";
import { orbStateOf } from "@chia/agent-elements/orb-state";
import { useAgentSession } from "@chia/agent-elements/provider";
import { isBusy } from "@chia/agent-elements/store";
import { AsciiBot } from "@chia/shaders/ascii-bot";
import { BotPose } from "@chia/shaders/bot-pose";
import TextShimmer from "@chia/ui/text-shimmer";

import { useChatDockStore } from "@/stores/chat-dock/store";

import { botPoseOf } from "./bot-pose";

/** The bot at the end of the conversation, acting out what the run is doing. */
export const ConversationBot = () => {
  const labels = useAgentLabels();
  const pose = useAgentSession(botPoseOf);
  // Once a step is live, its own row in the conversation names it.
  const isUnnamed = useAgentSession(
    (state) => isBusy(state) && orbStateOf(state.view.items) === null
  );

  return (
    <div className="flex items-end gap-2">
      <AsciiBot className="shrink-0" pose={pose} />
      {isUnnamed ? (
        <TextShimmer as="span" active className="text-xs" duration={2.5}>
          {labels.thinking}
        </TextShimmer>
      ) : null}
    </div>
  );
};

/** Hands the pose to the bot in the page header, which lives outside the session. */
export const BotPoseSync = () => {
  const pose = useAgentSession(botPoseOf);
  const setPose = useChatDockStore((state) => state.setPose);

  useEffect(() => {
    setPose(pose);
  }, [pose, setPose]);

  useEffect(() => () => setPose(BotPose.Idle), [setPose]);

  return null;
};
