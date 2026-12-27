import type {
  ContentReadPort,
  ProfileReadPort,
  WebPort,
} from "@chia/agent-content/types";
import {
  createPublicAgent,
  publicRunLimits,
  withheldTools,
} from "@chia/agent-public/agent";
import {
  PUBLIC_CONFIG_DEFAULTS,
  publicConfigSchema,
} from "@chia/agent-public/config";
import type { PublicConfig } from "@chia/agent-public/config";
import { publicMessageContext } from "@chia/agent-public/message";
import {
  assertPublicModel,
  listPublicModels,
  PUBLIC_AGENT_KIND,
  PUBLIC_SESSION_DEFAULTS,
} from "@chia/agent-public/models";
import type { ReportPort } from "@chia/agent-public/ports";
import { renderProfileBrief } from "@chia/agent-public/prompts/profile";
import { buildSystemPrompt } from "@chia/agent-public/prompts/system";
import { createMessageScreen } from "@chia/agent-public/screen";
import type { AgentAttachmentInput } from "@chia/agent-runtime/attachment";
import type { GuardProvider } from "@chia/ai/guard/provider";
import { CallerTier } from "@chia/auth/tier";
import type { DB } from "@chia/db/client";
import { getFeedById } from "@chia/db/repos/feeds";
import { isSignedInUser } from "@chia/db/repos/users";
import { Locale } from "@chia/db/types";
import { AppError, AppErrorCode } from "@chia/service-kit/errors";
import { isEnumValue } from "@chia/utils/is";

import type {
  AgentKindAdmitter,
  AgentKindDefinition,
  AgentKindExecutor,
} from "./kind";
import { runtimeOpener } from "./runtime";

/**
 * Binds `@chia/agent-public` to the host: a `public`-visibility content port, plus web access
 * and reporting for a signed-in owner. It keeps no row beside `agent.session`: a public session
 * is its conversation.
 */

/** No extension row; the loaded state is an empty object so the session stays visible. */
export type PublicAgentState = Record<string, never>;

export interface PublicAdmissionHost {
  /** Must be built with `public` visibility; the kind cannot check that, only rely on it. */
  createContentPort(options: { db: DB }): ContentReadPort;
  /** Null runs the kind unguarded, and without web access whatever the config says. */
  guard: GuardProvider | null;
}

export interface PublicExecutionHost extends PublicAdmissionHost {
  /** Published rows only, for the same reason. */
  createProfilePort(options: { db: DB }): ProfileReadPort;
  createWebPort(): WebPort;
  /** Files reports as `reporterId`; only ever built for a signed-in owner. */
  createReportPort(options: {
    db: DB;
    reporterId: string;
    sessionId: string;
  }): ReportPort;
}

const publicAgentKind: AgentKindDefinition<PublicAgentState, PublicConfig> = {
  kind: PUBLIC_AGENT_KIND,
  label: "Reader",
  description:
    "Answers visitors' questions about the author and the published posts, on the public site.",

  /**
   * Anyone with a user row; the operator raises this per deployment through the kind's
   * config. Lower tiers are metered by the shared weekly allowance and the running-turn
   * cap; only `Root` is not.
   */
  minTier: CallerTier.Guest,
  defaults: PUBLIC_SESSION_DEFAULTS,
  agent: createPublicAgent(),
  limits: publicRunLimits,

  models: {
    assert: assertPublicModel,
    list: listPublicModels,
  },

  config: {
    schema: publicConfigSchema,
    defaults: PUBLIC_CONFIG_DEFAULTS,
  },

  commands: [],
  skills: [],

  state: {
    create: () => Promise.resolve(),
    load: () => Promise.resolve({}),
    fork: () => Promise.resolve(),
    detail: () => Promise.resolve({}),
  },
};

/**
 * What the session's owner may use beyond reading the blog. Asked for the tools a message
 * offers and again for the ports a run gets, so neither relies on the other.
 */
const grantsOf = async (
  { guard }: PublicAdmissionHost,
  options: { db: DB; userId: string; config: PublicConfig }
) => {
  const signedIn = await isSignedInUser(options.db, { id: options.userId });
  return {
    web: signedIn && options.config.webAccess === true ? guard : null,
    report: signedIn,
  };
};

/**
 * Only a published post: the one the visitor is reading, or text selected in one. An
 * unpublished id fails like an unknown one, so an attachment cannot probe what the visitor
 * cannot read.
 */
const assertPublicAttachments = async (
  db: DB,
  attachments: readonly AgentAttachmentInput[]
) => {
  for (const attachment of attachments) {
    if (attachment.type === "draft" || attachment.type === "report") {
      throw new AppError(AppErrorCode.BadRequest, {
        message: `The public agent takes no "${attachment.type}" attachments.`,
      });
    }
    if (attachment.type === "selection" && attachment.source.type !== "feed") {
      throw new AppError(AppErrorCode.BadRequest, {
        message: `The public agent takes no "${attachment.source.type}" selections.`,
      });
    }
    const { id: feedId, locale } =
      attachment.type === "feed" ? attachment : attachment.source;
    // The locale is rendered for the model, so it is one of ours and never free text.
    if (!isEnumValue(Locale, locale)) {
      throw new AppError(AppErrorCode.BadRequest, {
        message: "Unknown locale.",
      });
    }
    if (!(await getFeedById(db, { feedId, published: true }))) {
      throw new AppError(AppErrorCode.NotFound, {
        message: `Unknown post: ${feedId}`,
      });
    }
  }
};

export const createPublicAgentAdmitter = (
  host: PublicAdmissionHost
): AgentKindAdmitter<PublicAgentState, PublicConfig> => ({
  ...publicAgentKind,

  async admit({ attachments, config, db, row, text }) {
    await assertPublicAttachments(db, attachments);
    if (
      host.guard &&
      !(await createMessageScreen(host.guard)({ text, attachments }))
    ) {
      throw new AppError(AppErrorCode.UnprocessableContent, {
        message: "This message was not sent to the assistant.",
      });
    }
    const [grants, message] = await Promise.all([
      grantsOf(host, { db, userId: row.userId, config }),
      publicMessageContext(attachments, host.createContentPort({ db })),
    ]);
    return {
      message: { text, ...message },
      tools: {
        remove: withheldTools({
          web: grants.web !== null,
          report: grants.report,
        }),
      },
    };
  },
});

export const createPublicAgentExecutor = (
  host: PublicExecutionHost
): AgentKindExecutor<PublicAgentState, PublicConfig> => ({
  ...publicAgentKind,

  async prepareRun({ config, db, row }) {
    const [grants, profile] = await Promise.all([
      grantsOf(host, { db, userId: row.userId, config }),
      host.createProfilePort({ db }).listPublished(),
    ]);
    return {
      openRuntime: runtimeOpener({
        agent: createPublicAgent(
          buildSystemPrompt({
            instructions: config.instructions,
            profile: renderProfileBrief(profile, { locale: Locale.ZhTW }),
            web: grants.web !== null,
            report: grants.report,
          })
        ),
        limits: publicRunLimits,
        ports: {
          content: host.createContentPort({ db }),
          web: grants.web
            ? {
                web: host.createWebPort(),
                guard: grants.web,
                searches: 0,
                fetches: 0,
                found: new Set<string>(),
              }
            : undefined,
          report: grants.report
            ? {
                port: host.createReportPort({
                  db,
                  reporterId: row.userId,
                  sessionId: row.id,
                }),
                sent: false,
              }
            : undefined,
        },
      }),
    };
  },
});
