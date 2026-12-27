import { describe, expect, it } from "vitest";

import { BotPose } from "../../src/bot-pose";
import { POSE_SETTLED, blendStance, stanceOf } from "../../src/utils/bot-rig";

describe("stanceOf", () => {
  it("hops once when done and then rests like an idle bot", () => {
    expect(stanceOf(BotPose.Done, 0.2).hop).toBeGreaterThan(0);
    expect(stanceOf(BotPose.Done, POSE_SETTLED)).toEqual(
      stanceOf(BotPose.Idle, POSE_SETTLED)
    );
  });

  it("keeps every pose moving", () => {
    for (const pose of Object.values(BotPose)) {
      const seen = new Set(
        Array.from({ length: 30 }, (_, index) =>
          JSON.stringify(stanceOf(pose, index / 10))
        )
      );
      expect(seen.size, pose).toBeGreaterThan(1);
    }
  });
});

describe("blendStance", () => {
  it("runs from one stance to the other", () => {
    const from = stanceOf(BotPose.Failed, 0);
    const to = stanceOf(BotPose.Writing, 0.05);
    expect(blendStance(from, to, 0)).toEqual(from);
    expect(blendStance(from, to, 0.5).arm).toBeCloseTo((from.arm + to.arm) / 2);
    expect(blendStance(from, to, 1).bob).toBeCloseTo(to.bob);
  });
});
