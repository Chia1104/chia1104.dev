"use client";

import type { ComponentType } from "react";

import type { ToolItem } from "@chia1104/motoko-wire";
import { Chip, Disclosure } from "@heroui/react";
import { Ban, Check, CircleX, LoaderCircle, ShieldAlert } from "lucide-react";
import { ThinkingOrb } from "thinking-orbs";

import TextShimmer from "@chia/ui/text-shimmer";
import { cn } from "@chia/ui/utils/cn.util";

import { useAgentLabels } from "./labels-context.tsx";
import { isLiveTool, orbStateOfTool } from "./orb-state.ts";

/** Kind-specific view of one tool's result, keyed by tool name. */
export type ToolRenderer = ComponentType<{ tool: ToolItem }>;
export type ToolRenderers = Readonly<Record<string, ToolRenderer>>;

export const jsonOf = <TValue,>(value: TValue): string | null => {
  if (value === undefined) return null;
  try {
    return JSON.stringify(value, null, 2) ?? null;
  } catch {
    return String(value);
  }
};

const statusMeta = {
  drafting: { color: "accent", icon: LoaderCircle, spin: true },
  awaiting_reply: { color: "accent", icon: LoaderCircle, spin: true },
  running: { color: "accent", icon: LoaderCircle, spin: true },
  ok: { color: "success", icon: Check, spin: false },
  error: { color: "danger", icon: CircleX, spin: false },
  aborted: { color: "default", icon: Ban, spin: false },
  awaiting_approval: { color: "warning", icon: ShieldAlert, spin: false },
} as const satisfies Record<
  ToolItem["status"],
  {
    color: "accent" | "danger" | "default" | "success" | "warning";
    icon: ComponentType<{ className?: string }>;
    spin: boolean;
  }
>;

export const ToolStatusChip = ({ tool }: { tool: ToolItem }) => {
  const labels = useAgentLabels();
  const meta = statusMeta[tool.status];
  const label = {
    drafting: labels.toolRunning,
    awaiting_reply: labels.toolRunning,
    running: labels.toolRunning,
    ok: labels.toolDone,
    error: labels.toolFailed,
    aborted: labels.toolAborted,
    awaiting_approval: labels.toolAwaitingApproval,
  }[tool.status];
  return (
    <Chip color={meta.color} size="sm" variant="soft">
      <Chip.Label className="text-xs">{label}</Chip.Label>
    </Chip>
  );
};

const JsonBlock = ({ label, value }: { label: string; value: string }) => (
  <div className="flex flex-col gap-1">
    <span className="text-muted text-[11px] tracking-wide uppercase">
      {label}
    </span>
    <pre className="bg-surface-secondary text-foreground max-h-64 overflow-auto rounded-2xl p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">
      {value}
    </pre>
  </div>
);

export const DefaultToolBody = ({ tool }: { tool: ToolItem }) => {
  const labels = useAgentLabels();
  const args = jsonOf(tool.args);
  const details = jsonOf(tool.details);
  return (
    <div className="flex flex-col gap-3">
      {args ? <JsonBlock label={labels.arguments} value={args} /> : null}
      {details ? <JsonBlock label={labels.result} value={details} /> : null}
    </div>
  );
};

/** What a search that found nothing shows in place of its list. */
export const NoResults = () => (
  <p className="text-muted text-xs">{useAgentLabels().noResults}</p>
);

export interface ToolCallProps {
  tool: ToolItem;
  renderers?: ToolRenderers;
  className?: string;
}

export const ToolCall = ({ className, renderers, tool }: ToolCallProps) => {
  const Body = renderers?.[tool.toolName] ?? DefaultToolBody;
  const live = isLiveTool(tool);
  return (
    <Disclosure
      className={cn("bg-surface border-border rounded-3xl border", className)}>
      <Disclosure.Heading>
        <Disclosure.Trigger className="text-muted flex h-8 w-full items-center justify-start gap-2.5 px-3 text-left text-sm">
          <span className="grid size-4 shrink-0 place-items-center">
            {live ? (
              <ThinkingOrb
                aria-hidden
                state={orbStateOfTool(tool)}
                size={20}
                className="size-4"
              />
            ) : tool.status === "ok" ? (
              <Check className="text-success size-3.5" />
            ) : tool.status === "aborted" ? (
              <Ban className="text-muted size-3.5" />
            ) : (
              <CircleX className="text-danger size-3.5" />
            )}
          </span>
          <TextShimmer
            as="span"
            active={live}
            className="text-foreground truncate text-xs"
            duration={2.5}>
            {tool.label}
          </TextShimmer>
          <span className="text-muted hidden truncate font-mono text-xs sm:inline">
            {tool.toolName}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-2">
            <ToolStatusChip tool={tool} />
            <Disclosure.Indicator className="size-3.5" />
          </span>
        </Disclosure.Trigger>
      </Disclosure.Heading>
      <Disclosure.Content>
        <Disclosure.Body className="px-3 pb-3">
          <Body tool={tool} />
        </Disclosure.Body>
      </Disclosure.Content>
    </Disclosure>
  );
};
