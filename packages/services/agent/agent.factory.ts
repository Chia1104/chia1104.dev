import type { LiveChannel, SessionStore } from "@chia1104/motoko-durable";

import { assertAgentKind } from "@chia/agent-host/kind";
import type { AgentKindAdmitter, AgentKindEntry } from "@chia/agent-host/kind";
import type { CallerTier } from "@chia/auth/tier";
import type { EncryptedAgentCredentials } from "@chia/workflow-control/agent-schema";

import type { AgentAdminService } from "./admin";
import type { AgentKindService } from "./agent.service";

type LoadedAgentKind = AgentKindAdmitter<unknown, object>;

export interface AgentServiceHost {
  /** The keys the caller registered, still encrypted: this process only passes them on. */
  readCredentials(headers: Headers): EncryptedAgentCredentials | undefined;
  /** Where Motoko keeps conversations, shared with the process that runs them. */
  openConversations(): Promise<{ store: SessionStore; live: LiveChannel }>;
}

export interface CreateAgentFactoryOptions extends AgentServiceHost {
  /**
   * The kinds this process serves, keyed by stable id in presentation order. Each entry
   * carries the eager tier floor and a dynamic import that keeps the domain package off
   * the non-agent boot path.
   */
  kinds: Readonly<Record<string, AgentKindEntry>>;
}

/**
 * Host-specific environment declared once; each resolve gets a fresh stateless service.
 * Definitions are not stored in a Map; dynamic import caching is sufficient.
 */
export interface AgentFactory {
  readonly kinds: readonly string[];
  /** The registered tier floor for `kind`, readable without loading the definition. */
  minTierOf(kind: string): CallerTier | undefined;
  load(kind: string): Promise<LoadedAgentKind | undefined>;
  create(kind: string): Promise<AgentKindService | undefined>;
  createAdmin(): Promise<AgentAdminService>;
}

export const createAgentFactory = (
  options: CreateAgentFactoryOptions
): AgentFactory => {
  /** `kind` arrives from client input and session rows; a Map keeps prototype names from matching. */
  const entries = new Map(Object.entries(options.kinds));
  const kinds = [...entries.keys()];

  const load = async (kind: string): Promise<LoadedAgentKind | undefined> => {
    const entry = entries.get(kind);
    if (!entry) return undefined;
    const definition = assertAgentKind(kind, await entry.load());
    if (definition.minTier !== entry.minTier) {
      throw new Error(
        `Agent kind "${kind}" is registered with a different minTier than its definition.`
      );
    }
    return definition;
  };

  return {
    kinds,
    minTierOf: (kind) => entries.get(kind)?.minTier,
    load,
    async create(kind) {
      const definition = await load(kind);
      if (!definition) return undefined;
      const { createAgentKindService } = await import("./kind.service");
      return createAgentKindService(definition, options);
    },
    async createAdmin() {
      const { createAgentAdminService } = await import("./admin");
      return createAgentAdminService({ kinds, load });
    },
  };
};
