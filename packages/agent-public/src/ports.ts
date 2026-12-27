import type { ContentToolContext, WebPort } from "@chia/agent-content/types";
import type { GuardProvider } from "@chia/ai/guard/provider";
import type { FeedReportCategory } from "@chia/db/schema";
import type { Locale } from "@chia/db/types";

export interface ReportIssueInput {
  slug: string;
  locale: Locale;
  headingPath?: string;
  quote?: string;
  category: FeedReportCategory;
  claim: string;
  assessment: string;
  suggestion?: string;
}

/**
 * Files a reader's correction for the operator. The host binds it to the session's signed-in
 * owner; it resolves only published posts and throws with a message the model can relay.
 */
export interface ReportPort {
  submit(
    input: ReportIssueInput,
    signal?: AbortSignal
  ): Promise<{ id: number }>;
}

/** Web access for one run; the counts bound requests the usage ledger does not meter. */
export interface PublicWebTurn {
  web: WebPort;
  /** Every page is checked before the model reads it, so there is no web access without a guard. */
  guard: GuardProvider;
  searches: number;
  fetches: number;
  /** URLs this run's searches returned, without their fragments. */
  found: Set<string>;
}

export interface PublicToolContext extends ContentToolContext {
  /** Granted by the host for signed-in visitors. */
  web?: PublicWebTurn;
  /** Granted by the host when the session's owner is signed in; one report per run. */
  report?: { port: ReportPort; sent: boolean };
}
