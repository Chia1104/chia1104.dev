import { createPublicAgentAdmitter } from "@chia/agent-host/public";
import { resolveGuardProvider } from "@chia/ai/guard/provider";
import {
  ContentVisibility,
  createContentReadPort,
} from "@chia/services/agent/content-read.port";
import { getAdminId } from "@chia/utils/config";

/** `getAdminId()` is whose posts a visitor may attach, not who is asking. */
export const publicAgentKind = createPublicAgentAdmitter({
  createContentPort: ({ db }) =>
    createContentReadPort({
      db,
      authorId: getAdminId(),
      visibility: ContentVisibility.Public,
    }),
  guard: resolveGuardProvider(),
});
