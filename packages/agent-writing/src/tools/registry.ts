import { ContentToolName } from "@chia/agent-content/tools/registry";

/** Tool names, kept apart from the tools so clients and prompts can use one without importing them. */

export const ToolName = {
  ReadSkill: "read_skill",
  ...ContentToolName,
  WebSearch: "web_search",
  FetchUrl: "fetch_url",
  GitHubResolveRef: "github_resolve_ref",
  GitHubListTree: "github_list_tree",
  GitHubReadFile: "github_read_file",
  SearchMemory: "search_memory",
  GetMemory: "get_memory",
  SaveMemory: "save_memory",
  ProposeLesson: "propose_lesson",
  ListDrafts: "list_drafts",
  NewDraft: "new_draft",
  OpenDraft: "open_draft",
  ReadDraft: "read_draft",
  WriteDraft: "write_draft",
  EditDraftContent: "edit_draft_content",
  ReplaceSection: "replace_section",
  CommitDraft: "commit_draft",
  SetPublished: "set_published",
} as const;

export type ToolName = (typeof ToolName)[keyof typeof ToolName];
