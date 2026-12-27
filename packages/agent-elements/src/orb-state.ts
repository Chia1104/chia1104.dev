import type { SessionViewItem, ToolItem } from "@chia1104/motoko-wire";
import type { OrbState } from "thinking-orbs";

export type { OrbState };

/** Tools whose motion reads better than their tier's default. */
const BY_TOOL = {
  web_search: "searching",
  search_posts: "searching",
  fetch_url: "connecting",
} satisfies Record<string, OrbState>;

/** Tiers are an open string per kind; anything unknown falls back to `working`. */
const BY_TIER = {
  read: "working",
  draft: "weaving",
  commit: "shaping",
} satisfies Record<string, OrbState>;

const lookup = <TValue>(
  table: Record<string, TValue>,
  key: string
): TValue | undefined => (Object.hasOwn(table, key) ? table[key] : undefined);

export const orbStateOfTool = (tool: ToolItem): OrbState =>
  tool.status === "awaiting_approval"
    ? "breathing"
    : (lookup<OrbState>(BY_TOOL, tool.toolName) ??
      lookup<OrbState>(BY_TIER, tool.tier) ??
      "working");

/** Whether a call still has something to happen to it. */
export const isLiveTool = (tool: ToolItem): boolean =>
  tool.status !== "ok" && tool.status !== "error" && tool.status !== "aborted";

/** `null` when nothing at the tail is live. */
export const orbStateOf = (
  items: readonly SessionViewItem[]
): OrbState | null => {
  const last = items.at(-1);
  if (!last) return null;
  if (last.kind === "tool") {
    return isLiveTool(last) ? orbStateOfTool(last) : null;
  }
  if (last.kind === "assistant" && last.streaming) {
    return last.text ? "composing" : "solving";
  }
  return null;
};
