import { defineAgent } from "@chia1104/motoko-core";

import { contentReadTools } from "@chia/agent-content/tools/read";

import { PUBLIC_AGENT_KIND } from "./models.ts";
import type { PublicToolContext } from "./ports.ts";
import { ReportToolName, WebToolName } from "./tools/registry.ts";
import { reportIssueTool } from "./tools/report.tool.ts";
import { fetchUrlTool, webSearchTool } from "./tools/web.tool.ts";

/**
 * The tool calls are a soft limit that leaves room for a follow-up search; the rounds end a
 * model that keeps browsing. The time is the visitor's patience.
 */
export const publicRunLimits = {
  maxToolCalls: 6,
  maxTurns: 10,
  maxRunMs: 2 * 60 * 1000,
};

/** What a session is granted beyond reading the blog; decided per message. */
export interface PublicGrants {
  web: boolean;
  report: boolean;
}

/** The tools a session goes without. */
export const withheldTools = (grants: PublicGrants): string[] => [
  ...(grants.web ? [] : Object.values(WebToolName)),
  ...(grants.report ? [] : Object.values(ReportToolName)),
];

/** The public agent with one run's instructions. Nothing it does needs approval. */
export const createPublicAgent = (instructions = "") =>
  defineAgent<PublicToolContext>({
    kind: PUBLIC_AGENT_KIND,
    instructions,
    // Order is the order the model sees the tools in.
    tools: [...contentReadTools, webSearchTool, fetchUrlTool, reportIssueTool],
  });
