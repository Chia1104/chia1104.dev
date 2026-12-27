import { createAgentFactory } from "@chia/services/agent/agent.factory";

import { readEncryptedAgentCredentials } from "../services/agent-credentials.service";

import { agentKindFloors } from "./kinds";

/** Host bindings only; all session and admin behavior lives in oRPC. */
export const agentFactory = createAgentFactory({
  kinds: {
    writing: {
      minTier: agentKindFloors.writing,
      load: () =>
        import("@chia/agent-host/writing").then(
          (module) => module.writingAgentAdmitter
        ),
    },
    public: {
      minTier: agentKindFloors.public,
      load: () => import("./public").then((module) => module.publicAgentKind),
    },
  },
  readCredentials: readEncryptedAgentCredentials,
  openConversations: () =>
    import("@chia/agent-host/conversations").then((module) =>
      module.openAgentConversations()
    ),
});
