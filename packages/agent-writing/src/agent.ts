import { defineAgent } from "@chia1104/motoko-core";

import { contentReadTools } from "@chia/agent-content/tools/read";

import { WRITING_AGENT_KIND } from "./models.ts";
import { commitDraftTool, setPublishedTool } from "./tools/commit.tool.ts";
import {
  editDraftContentTool,
  listDraftsTool,
  newDraftTool,
  openDraftTool,
  readDraftTool,
  replaceSectionTool,
  writeDraftTool,
} from "./tools/draft.tool.ts";
import {
  githubListTreeTool,
  githubReadFileTool,
  githubResolveRefTool,
} from "./tools/github.tool.ts";
import {
  getMemoryTool,
  proposeLessonTool,
  saveMemoryTool,
  searchMemoryTool,
} from "./tools/memory.tool.ts";
import { fetchUrlTool, webSearchTool } from "./tools/retrieval.tool.ts";
import { readSkillTool } from "./tools/skill.tool.ts";
import { WritingToolTier } from "./types.ts";
import type { WritingToolContext } from "./types.ts";

/**
 * Leaves headroom for a research-heavy turn. The tool calls are a soft limit the model is told
 * about; the rounds and the time end a run that goes on regardless.
 */
export const writingRunLimits = {
  maxToolCalls: 40,
  maxTurns: 50,
  maxRunMs: 15 * 60 * 1000,
};

/** The writing agent with one run's instructions; without them, what a session can call and must ask for. */
export const createWritingAgent = (instructions = "") =>
  defineAgent<WritingToolContext>({
    kind: WRITING_AGENT_KIND,
    instructions,
    policy: { requiresApproval: [WritingToolTier.Commit] },
    // Order is the order the model sees the tools in.
    tools: [
      readSkillTool,
      ...contentReadTools,
      webSearchTool,
      fetchUrlTool,
      githubResolveRefTool,
      githubListTreeTool,
      githubReadFileTool,
      searchMemoryTool,
      getMemoryTool,
      saveMemoryTool,
      proposeLessonTool,
      listDraftsTool,
      newDraftTool,
      openDraftTool,
      readDraftTool,
      writeDraftTool,
      editDraftContentTool,
      replaceSectionTool,
      commitDraftTool,
      setPublishedTool,
    ],
  });
