import { ContentToolName } from "@chia/agent-content/tools/registry";

/** Named like the writing kind's, so clients show the same activity for both. */
export const WebToolName = {
  WebSearch: "web_search",
  FetchUrl: "fetch_url",
} as const;

export type WebToolName = (typeof WebToolName)[keyof typeof WebToolName];

export const ReportToolName = {
  ReportIssue: "report_issue",
} as const;

export type ReportToolName =
  (typeof ReportToolName)[keyof typeof ReportToolName];

export const ToolName = {
  ...ContentToolName,
  ...WebToolName,
  ...ReportToolName,
} as const;

export type ToolName = (typeof ToolName)[keyof typeof ToolName];
