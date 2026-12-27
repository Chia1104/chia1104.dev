import { describe, expect, it } from "vitest";

import { writingRunLimits } from "@chia/agent-writing/agent";

import {
  createPublicAgent,
  publicRunLimits,
  withheldTools,
} from "../src/agent.ts";
import { ToolName } from "../src/tools/registry.ts";

describe("createPublicAgent", () => {
  it("has every named tool, reads with all but the report, and never asks for approval", () => {
    const agent = createPublicAgent();
    expect(agent.tools.map((tool) => tool.name).sort()).toEqual(
      Object.values(ToolName).sort()
    );
    for (const tool of agent.tools) {
      expect(tool.tier).toBe(
        tool.name === ToolName.ReportIssue ? "report" : "read"
      );
      expect(agent.policy.requiresApproval(tool.tier, tool.name)).toBe(false);
    }
  });

  it("withholds what a visitor was not granted", () => {
    expect(withheldTools({ web: true, report: true })).toEqual([]);
    expect(withheldTools({ web: false, report: false }).sort()).toEqual(
      [ToolName.FetchUrl, ToolName.ReportIssue, ToolName.WebSearch].sort()
    );
  });
});

/** The public limits are the cost boundary; they must stay strictly inside the author's. */
describe("publicRunLimits", () => {
  it("is tighter than the writing limits on every axis", () => {
    expect(publicRunLimits.maxToolCalls).toBeLessThan(
      writingRunLimits.maxToolCalls
    );
    expect(publicRunLimits.maxTurns).toBeLessThan(writingRunLimits.maxTurns);
    expect(publicRunLimits.maxRunMs).toBeLessThan(writingRunLimits.maxRunMs);
    expect(publicRunLimits.maxToolCalls).toBeLessThan(publicRunLimits.maxTurns);
  });
});
