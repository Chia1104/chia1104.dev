"use client";

import { useState } from "react";

import { canContinue } from "@chia1104/motoko-wire";
import type { CompactionItem, RunNoticeItem } from "@chia1104/motoko-wire";
import { Alert, Button } from "@heroui/react";
import { CircleAlert } from "lucide-react";

import { cn } from "@chia/ui/utils/cn.util";

import { Expandable } from "./expandable.tsx";
import { useAgentLabels } from "./labels-context.tsx";
import { errorHeadlineOf } from "./labels.ts";
import { useAgentSession } from "./provider.tsx";

/** Compaction summaries can run long; clip after a few lines. */
const SUMMARY_MAX_HEIGHT = 160;

export interface NoticeProps {
  notice: CompactionItem | RunNoticeItem;
  className?: string;
}

const CLASS_NAME = "bg-surface-secondary gap-2 px-2.5 py-2";

const CompactionNotice = ({
  className,
  summary,
}: {
  className?: string;
  summary: string;
}) => {
  const labels = useAgentLabels();
  return (
    <Alert className={cn(CLASS_NAME, className)}>
      <Alert.Indicator>
        <CircleAlert className="size-4" />
      </Alert.Indicator>
      <Alert.Content className="min-w-0">
        <Alert.Title>{labels.compacted}</Alert.Title>
        <Expandable
          className="w-full min-w-0"
          maxHeight={SUMMARY_MAX_HEIGHT}
          toggleClassName="-ml-1.5 pt-1">
          <Alert.Description className="wrap-break-word whitespace-pre-wrap">
            {summary}
          </Alert.Description>
        </Expandable>
      </Alert.Content>
    </Alert>
  );
};

/** Offers to carry the run on while it is the newest one. */
const RunNotice = ({
  className,
  notice,
}: {
  className?: string;
  notice: RunNoticeItem;
}) => {
  const labels = useAgentLabels();
  const resumable = useAgentSession(
    ({ pendingPrompt, view }) =>
      pendingPrompt === null &&
      canContinue(view) &&
      view.items.findLast((item) => item.kind === "notice") === notice
  );
  const resume = useAgentSession((state) => state.resume);
  const [resuming, setResuming] = useState(false);
  const onResume = async () => {
    setResuming(true);
    try {
      await resume();
    } catch {
      // The store recorded the failure; the button stays for another try.
    } finally {
      setResuming(false);
    }
  };

  return (
    <Alert className={cn(CLASS_NAME, className)} status="danger">
      <Alert.Indicator>
        <CircleAlert className="size-4" />
      </Alert.Indicator>
      <Alert.Content className="min-w-0">
        <Alert.Title>{errorHeadlineOf(labels, notice.code)}</Alert.Title>
      </Alert.Content>
      {resumable ? (
        <Button
          isPending={resuming}
          onPress={() => void onResume()}
          size="sm"
          variant="secondary">
          {labels.continueRun}
        </Button>
      ) : null}
    </Alert>
  );
};

export const Notice = ({ className, notice }: NoticeProps) =>
  notice.kind === "compaction" ? (
    <CompactionNotice className={className} summary={notice.summary} />
  ) : (
    <RunNotice className={className} notice={notice} />
  );
