import { describe, expect, it } from "vitest";

import { defaultAgentLabels } from "@chia/agent-elements/labels";
import { AgentConnection } from "@chia/agent-elements/store";
import type { AgentSessionState } from "@chia/agent-elements/store";
import { BotPose } from "@chia/shaders/bot-pose";

import { botPoseOf } from "@/components/agent/bot-pose";

type View = AgentSessionState["view"];
type Item = View["items"][number];

const user: Item = {
  kind: "user",
  messageId: "u1",
  text: "hi",
  streaming: false,
};

const reply = (
  overrides: { text?: string; streaming?: boolean } = {}
): Item => ({
  kind: "assistant",
  messageId: "a1",
  text: "",
  streaming: true,
  ...overrides,
});

const tool = (toolName: string): Item => ({
  kind: "tool",
  toolCallId: "t1",
  toolName,
  label: toolName,
  tier: "read",
  args: {},
  status: "running",
});

const poseOf = (
  view: Partial<View>,
  overrides: Partial<AgentSessionState> = {}
) =>
  botPoseOf({
    sessionId: "s1",
    kind: "public",
    labels: defaultAgentLabels,
    view: { items: [], pendingApprovals: [], status: "idle", ...view },
    connection: AgentConnection.Live,
    pendingPrompt: null,
    composerSeed: null,
    failure: null,
    composerCompact: false,
    ...overrides,
  });

describe("botPoseOf", () => {
  it("idles in an empty conversation", () => {
    expect(poseOf({})).toBe(BotPose.Idle);
  });

  it("thinks from the moment a message is sent, whatever came before it", () => {
    const items = [user, reply({ text: "earlier", streaming: false })];
    expect(poseOf({ items }, { pendingPrompt: "hi" })).toBe(BotPose.Thinking);
    expect(poseOf({ items: [user], status: "running" })).toBe(BotPose.Thinking);
    expect(poseOf({ items: [user, reply()], status: "running" })).toBe(
      BotPose.Thinking
    );
  });

  it("tells searching from other tools", () => {
    const during = (name: string) =>
      poseOf({ items: [user, tool(name)], status: "running" });
    expect(during("search_posts")).toBe(BotPose.Searching);
    expect(during("read_post")).toBe(BotPose.Working);
  });

  it("writes while the reply streams and is done once it ended", () => {
    const text = "Three posts";
    expect(poseOf({ items: [user, reply({ text })], status: "running" })).toBe(
      BotPose.Writing
    );
    expect(poseOf({ items: [user, reply({ text, streaming: false })] })).toBe(
      BotPose.Done
    );
  });

  it("waits for a decision", () => {
    expect(poseOf({ items: [user], status: "awaiting_approval" })).toBe(
      BotPose.Waiting
    );
  });

  it("fails with the run and with the request, but not when the reader stopped it", () => {
    const ended = (reason: "error" | "aborted"): Partial<View> => ({
      items: [user, { kind: "notice", reason }],
    });
    expect(poseOf(ended("error"))).toBe(BotPose.Failed);
    expect(poseOf({}, { failure: "offline" })).toBe(BotPose.Failed);
    expect(poseOf(ended("aborted"))).toBe(BotPose.Idle);
  });
});
