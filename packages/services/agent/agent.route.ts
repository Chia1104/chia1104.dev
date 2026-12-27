import { withORPCErrors } from "@chia/service-kit/adapters/orpc";

import { contractOS } from "../shared/context";
import { callerGuard } from "../shared/guards/caller.guard";

import { agentAdminRouter } from "./admin.route";
import {
  agentCallerOf,
  agentKindGuard,
  agentSessionGuard,
  canUseAgentKind,
} from "./agent-session.guard";
import {
  requireAgentKind,
  resolveAgentKindFloor,
  resolveAgentKindFloors,
} from "./agent.service";
import type { AgentKindService } from "./agent.service";

/**
 * Creation and capability requests resolve by an explicit kind; session-scoped requests resolve
 * from the stored session, so a client cannot drive a session through another kind's tools.
 * Who may use a kind is that kind's `minTier`, not `callerGuard()`.
 */

const resolveCaller = callerGuard();

/**
 * Kind is optional here: an explicit kind the caller may not use is refused; an omitted kind
 * lists whichever kinds the caller may use.
 */
export const listAgentSessionsRoute = contractOS.agent.sessions.list
  .use(resolveCaller)
  .handler(async (opts) => {
    const agentCaller = agentCallerOf(opts.context, opts.errors);
    let services: AgentKindService[];
    if (opts.input?.kind) {
      const floor = await resolveAgentKindFloor(opts.context, opts.input.kind);
      if (!canUseAgentKind(agentCaller, floor)) throw opts.errors.FORBIDDEN();
      services = [await requireAgentKind(opts.context, opts.input.kind)];
    } else {
      // Tier-filter first, so a kind the caller cannot use is never loaded.
      const floors = await resolveAgentKindFloors(opts.context);
      services = await Promise.all(
        [...floors]
          .filter(([, floor]) => canUseAgentKind(agentCaller, floor))
          .map(([kind]) => requireAgentKind(opts.context, kind))
      );
    }
    const pages = await Promise.all(
      services.map((service) => service.listSessions(agentCaller, opts.input))
    );
    const limit = opts.input?.limit ?? 50;
    return {
      items: pages
        .flatMap((page) => page.items)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, limit),
      nextCursor: null,
    };
  });

export const createAgentSessionRoute = contractOS.agent.sessions.create
  .use(resolveCaller)
  .use(agentKindGuard())
  .handler(async (opts) => {
    const { caller, service } = opts.context.agent;
    return await service.createSession(caller, opts.input);
  });

export const getAgentSessionRoute = contractOS.agent.sessions.get
  .use(resolveCaller)
  .use(agentSessionGuard())
  .handler((opts) => {
    const { caller, service } = opts.context.agent;
    return withORPCErrors(() => service.getSession(caller, opts.input));
  });

export const deleteAgentSessionRoute = contractOS.agent.sessions.delete
  .use(resolveCaller)
  .use(agentSessionGuard())
  .handler(async (opts) => {
    const { caller, service } = opts.context.agent;
    await withORPCErrors(() => service.deleteSession(caller, opts.input));
    return { sessionId: opts.input.sessionId };
  });

export const updateAgentSessionSettingsRoute = contractOS.agent.sessions[
  "settings:update"
]
  .use(resolveCaller)
  .use(agentSessionGuard())
  .handler((opts) => {
    const { caller, service } = opts.context.agent;
    const { kind: _kind, ...input } = opts.input;
    return withORPCErrors(() => service.updateSettings(caller, input));
  });

export const submitAgentMessageRoute = contractOS.agent.sessions.submit
  .use(resolveCaller)
  .use(agentSessionGuard())
  .handler((opts) => {
    const { caller, service } = opts.context.agent;
    return withORPCErrors(() => service.submit(caller, opts.input));
  });

export const continueAgentRunRoute = contractOS.agent.sessions.continue
  .use(resolveCaller)
  .use(agentSessionGuard())
  .handler((opts) => {
    const { caller, service } = opts.context.agent;
    return withORPCErrors(() => service.continue(caller, opts.input));
  });

export const followAgentEventsRoute = contractOS.agent.sessions.events
  .use(resolveCaller)
  .use(agentSessionGuard())
  .handler((opts) => {
    const { caller, service } = opts.context.agent;
    return service.events(caller, opts.input, opts.signal);
  });

export const abortAgentRoute = contractOS.agent.sessions.abort
  .use(resolveCaller)
  .use(agentSessionGuard())
  .handler(async (opts) => {
    const { caller, service } = opts.context.agent;
    await withORPCErrors(() => service.abort(caller, opts.input));
    return { sessionId: opts.input.sessionId };
  });

export const approveAgentToolRoute = contractOS.agent.sessions.approve
  .use(resolveCaller)
  .use(agentSessionGuard())
  .handler(async (opts) => {
    const { caller, service } = opts.context.agent;
    const { approved, comment, sessionId, toolCallId } = opts.input;
    await withORPCErrors(() =>
      service.approve(caller, { sessionId, toolCallId, approved, comment })
    );
    return { toolCallId, approved };
  });

export const compactAgentSessionRoute = contractOS.agent.sessions.compact
  .use(resolveCaller)
  .use(agentSessionGuard())
  .handler(async (opts) => {
    const { caller, service } = opts.context.agent;
    await withORPCErrors(() => service.compact(caller, opts.input));
    return { sessionId: opts.input.sessionId };
  });

export const rewindAgentSessionRoute = contractOS.agent.sessions.rewind
  .use(resolveCaller)
  .use(agentSessionGuard())
  .handler((opts) => {
    const { caller, service } = opts.context.agent;
    return withORPCErrors(() => service.rewind(caller, opts.input));
  });

export const forkAgentSessionRoute = contractOS.agent.sessions.fork
  .use(resolveCaller)
  .use(agentSessionGuard())
  .handler((opts) => {
    const { caller, service } = opts.context.agent;
    return withORPCErrors(() => service.fork(caller, opts.input));
  });

/** No kind to resolve: the standing is the caller's own, so only the caller floor applies. */
export const getAgentUsageRoute = contractOS.agent.usage.me
  .use(resolveCaller)
  .handler(async (opts) => {
    const caller = agentCallerOf(opts.context, opts.errors);
    // The quota's model catalogue stays out of the boot path.
    const { readAgentUsageStanding } = await import("@chia/agent-host/quota");
    return readAgentUsageStanding(opts.context.db, caller);
  });

export const listAgentModelsRoute = contractOS.agent.models.list
  .use(resolveCaller)
  .use(agentKindGuard())
  .handler(async (opts) => {
    const { caller, service } = opts.context.agent;
    return await service.listModels(caller);
  });

export const listAgentCapabilitiesRoute = contractOS.agent.capabilities.list
  .use(resolveCaller)
  .use(agentKindGuard())
  .handler(async (opts) => await opts.context.agent.service.listCapabilities());

export const agentRouter = contractOS.agent.router({
  sessions: {
    list: listAgentSessionsRoute,
    create: createAgentSessionRoute,
    get: getAgentSessionRoute,
    delete: deleteAgentSessionRoute,
    "settings:update": updateAgentSessionSettingsRoute,
    submit: submitAgentMessageRoute,
    continue: continueAgentRunRoute,
    events: followAgentEventsRoute,
    abort: abortAgentRoute,
    approve: approveAgentToolRoute,
    compact: compactAgentSessionRoute,
    rewind: rewindAgentSessionRoute,
    fork: forkAgentSessionRoute,
  },
  models: {
    list: listAgentModelsRoute,
  },
  capabilities: {
    list: listAgentCapabilitiesRoute,
  },
  usage: {
    me: getAgentUsageRoute,
  },
  admin: agentAdminRouter,
});
