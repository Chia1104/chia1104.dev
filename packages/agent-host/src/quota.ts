import { CallerTier } from "@chia/auth/tier";
import type { DB } from "@chia/db/client";
import {
  countRunningAgentSessions,
  lockAgentUser,
  moveAgentSessionRunning,
  readAgentSessionRunning,
} from "@chia/db/repos/agent";
import { getAgentQuotaConfig } from "@chia/db/repos/agent/config";
import { sumAgentUsageCost } from "@chia/db/repos/agent/usage";
import { AgentCredentialSource } from "@chia/db/schema";
import type { AgentQuotaConfig } from "@chia/db/schema";
import { AppError, AppErrorCode } from "@chia/service-kit/errors";
import dayjs from "@chia/utils/day";

import { costToMicros, microsToUsd } from "./usage";

/**
 * How much house spend a caller below `Root` may run up per week. The numbers are the
 * operator's `agent.quota_config` row over the code defaults. Only house-paid calls count: a
 * BYOK call is recorded in the ledger but is the user's own bill.
 */

export interface AgentQuota {
  /** Per week, in the ledger's micro-dollars. `0` closes the agent to every limited tier. */
  weeklyLimitMicros: number;
  /** IANA zone the week is counted in; it turns over on Monday 00:00 there. */
  resetTimeZone: string;
  /**
   * Turns one user may have executing at once, across all their sessions. Bounds what one
   * visitor can put on the single-replica runner regardless of remaining allowance. `0` closes
   * new turns to every limited tier.
   */
  maxRunningTurns: number;
}

export const systemTimeZone = (): string =>
  Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Whether the runtime's zone data knows `timeZone`; aliases such as `Asia/Taipei` included. */
export const isTimeZone = (timeZone: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
};

export const AGENT_QUOTA_DEFAULTS: AgentQuota = {
  weeklyLimitMicros: costToMicros(0.3),
  resetTimeZone: systemTimeZone(),
  maxRunningTurns: 3,
};

/** The bills a quota counts: the house account's only. */
export const QUOTA_CREDENTIAL_SOURCES: readonly AgentCredentialSource[] = [
  AgentCredentialSource.House,
];

/** Tiers the quota never applies to. */
export const isQuotaExempt = (tier: CallerTier): boolean =>
  tier >= CallerTier.Root;

/**
 * The row over the defaults. A zone the runtime no longer knows falls back to the default
 * rather than failing every turn on a stale row.
 */
export const effectiveAgentQuota = (
  row:
    | Pick<
        AgentQuotaConfig,
        "weeklyLimitMicros" | "resetTimeZone" | "maxRunningTurns"
      >
    | undefined
): AgentQuota => ({
  weeklyLimitMicros:
    row?.weeklyLimitMicros ?? AGENT_QUOTA_DEFAULTS.weeklyLimitMicros,
  resetTimeZone:
    row?.resetTimeZone && isTimeZone(row.resetTimeZone)
      ? row.resetTimeZone
      : AGENT_QUOTA_DEFAULTS.resetTimeZone,
  maxRunningTurns: row?.maxRunningTurns ?? AGENT_QUOTA_DEFAULTS.maxRunningTurns,
});

export const loadAgentQuota = async (db: DB): Promise<AgentQuota> =>
  effectiveAgentQuota(await getAgentQuotaConfig(db));

export interface UsagePeriod {
  /** Inclusive. */
  start: Date;
  /** Exclusive; when the allowance is whole again. */
  end: Date;
}

/** The week `now` falls in: Monday 00:00 in `timeZone` to the next. */
export const weekPeriod = (now: Date, timeZone: string): UsagePeriod => {
  const start = dayjs(now).tz(timeZone).startOf("isoWeek");
  // Calendar addition keeps the old offset; reapplying the zone preserves local midnight
  // while picking up the offset on the far side of a DST transition.
  const end = start.add(1, "week").tz(timeZone, true);
  return {
    start: start.toDate(),
    end: end.toDate(),
  };
};

export interface AgentQuotaStanding {
  quota: AgentQuota;
  period: UsagePeriod;
  /** House spend so far this period, micro-dollars. */
  usedMicros: number;
}

export const readAgentQuotaStanding = async (
  db: DB,
  userId: string,
  now = new Date()
): Promise<AgentQuotaStanding> => {
  const quota = await loadAgentQuota(db);
  const period = weekPeriod(now, quota.resetTimeZone);
  const usedMicros = await sumAgentUsageCost(db, {
    userId,
    from: period.start,
    to: period.end,
    credentialSources: QUOTA_CREDENTIAL_SOURCES,
  });
  return { quota, period, usedMicros };
};

/** What `agent.usage.me` returns; mirrors the contract's `agentUsageStandingSchema`. */
export interface AgentUsageStanding {
  exempt: boolean;
  limitMicros: number | null;
  usedMicros: number;
  period: { start: string; end: string };
  timeZone: string;
  runningTurns: number;
  maxRunningTurns: number | null;
}

/**
 * The caller's standing as a client shows it. Read for everyone, exempt or not.
 */
export const readAgentUsageStanding = async (
  db: DB,
  caller: { tier: CallerTier; userId: string },
  now = new Date()
): Promise<AgentUsageStanding> => {
  const exempt = isQuotaExempt(caller.tier);
  const [standing, runningTurns] = await Promise.all([
    readAgentQuotaStanding(db, caller.userId, now),
    countRunningAgentSessions(db, {
      userId: caller.userId,
      since: runningCutoff(now),
    }),
  ]);
  return {
    exempt,
    limitMicros: exempt ? null : standing.quota.weeklyLimitMicros,
    usedMicros: standing.usedMicros,
    period: {
      start: standing.period.start.toISOString(),
      end: standing.period.end.toISOString(),
    },
    timeZone: standing.quota.resetTimeZone,
    runningTurns,
    maxRunningTurns: exempt ? null : standing.quota.maxRunningTurns,
  };
};

const formatReset = (period: UsagePeriod, timeZone: string): string =>
  new Intl.DateTimeFormat("en-US", {
    timeZone,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(period.end);

/**
 * Refuses a model call for a caller whose week is spent. Soft limit: the last call may overrun
 * by at most one turn, which the kind's turn budget bounds. Checked where the call is accepted,
 * never mid-turn.
 */
export const assertWithinAgentQuota = async (
  db: DB,
  caller: { tier: CallerTier; userId: string },
  now = new Date()
): Promise<void> => {
  if (isQuotaExempt(caller.tier)) return;
  const standing = await readAgentQuotaStanding(db, caller.userId, now);
  if (standing.usedMicros < standing.quota.weeklyLimitMicros) return;
  const timeZone = standing.quota.resetTimeZone;
  throw new AppError(AppErrorCode.QuotaExceeded, {
    message: `Weekly usage limit of $${microsToUsd(standing.quota.weeklyLimitMicros)} reached. It resets ${formatReset(standing.period, timeZone)} (${timeZone}).`,
    data: {
      limitMicros: standing.quota.weeklyLimitMicros,
      usedMicros: standing.usedMicros,
      resetAt: standing.period.end.toISOString(),
      timeZone,
    },
  });
};

/** A mark older than any run lasts was left by one that never let go of it. */
const RUNNING_MARK_TTL_MS = 30 * 60 * 1000;

const runningCutoff = (now: Date) =>
  new Date(now.getTime() - RUNNING_MARK_TTL_MS);

/**
 * Marks the session as running, or refuses a caller who already has `maxRunningTurns` going on
 * their other sessions. Counted under the caller's advisory lock, so two messages on two
 * sessions cannot both pass on the same count. `release` puts back what the mark was, for a run
 * the session did not admit after all.
 */
export const claimRunningTurn = async (
  db: DB,
  caller: { tier: CallerTier; userId: string },
  sessionId: string,
  now = new Date()
): Promise<{ release(): Promise<void> }> => {
  const previous = await db.transaction(async (tx) => {
    await lockAgentUser(tx, caller.userId);
    if (!isQuotaExempt(caller.tier)) {
      const quota = await loadAgentQuota(tx);
      const running = await countRunningAgentSessions(tx, {
        userId: caller.userId,
        since: runningCutoff(now),
        exceptSessionId: sessionId,
      });
      if (running >= quota.maxRunningTurns) {
        throw new AppError(AppErrorCode.TooManyRequests, {
          message:
            quota.maxRunningTurns === 0
              ? "New turns are closed right now."
              : `You already have ${running} turn${running === 1 ? "" : "s"} running. Wait for one to finish before starting another.`,
          data: {
            runningTurns: running,
            maxRunningTurns: quota.maxRunningTurns,
          },
        });
      }
    }
    const held = await readAgentSessionRunning(tx, sessionId);
    await moveAgentSessionRunning(tx, sessionId, { from: held, to: now });
    return held;
  });
  return {
    release: () =>
      moveAgentSessionRunning(db, sessionId, { from: now, to: previous }),
  };
};
