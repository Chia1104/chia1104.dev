import { describe, expect, it, vi } from "vitest";

import { FeedReportCategory } from "@chia/db/schema";
import { Locale } from "@chia/db/types";
import { toolContext } from "@chia/test/fixtures/agent";
import { createFakeContentReadPort } from "@chia/test/fixtures/content-read-port";

import type {
  PublicToolContext,
  ReportIssueInput,
  ReportPort,
} from "../src/ports.ts";
import { reportIssueTool } from "../src/tools/report.tool.ts";

const input: ReportIssueInput = {
  slug: "hello-world",
  locale: Locale.En,
  headingPath: "Setup > Install",
  quote: "Run npm i foo@1.",
  category: FeedReportCategory.Outdated,
  claim: "foo 2 changed the install command.",
  assessment: "The post pins foo 1; the claim is plausible but unchecked.",
};

const reportTool = (port?: ReportPort) => {
  const ports: PublicToolContext = {
    content: createFakeContentReadPort<never, never>(),
    report: port && { port, sent: false },
  };
  return async (params: ReportIssueInput) =>
    (await reportIssueTool.execute(params, toolContext(ports))).text;
};

describe("report_issue", () => {
  it("refuses a guest", async () => {
    await expect(reportTool()(input)).rejects.toThrow(/signed-in/);
  });

  it("files the report through the port and sends one per turn", async () => {
    const submit = vi.fn(() => Promise.resolve({ id: 7 }));
    const report = reportTool({ submit });

    await expect(report(input)).resolves.toContain("Sent report #7");
    expect(submit).toHaveBeenCalledWith(input, expect.any(AbortSignal));
    await expect(report(input)).rejects.toThrow(/already sent a report/);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("lets a refused report be retried in the same turn", async () => {
    const submit = vi
      .fn<ReportPort["submit"]>()
      .mockRejectedValueOnce(new Error("No published post"))
      .mockResolvedValueOnce({ id: 8 });
    const report = reportTool({ submit });

    await expect(report(input)).rejects.toThrow("No published post");
    await expect(report(input)).resolves.toContain("Sent report #8");
  });
});
