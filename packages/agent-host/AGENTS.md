# `@chia/agent-host`

Shared host bindings used by `service` and `workflow` to load and run agent kinds.

## Boundaries

- This package owns kind resolution, host configuration, credentials, quota, task and usage bindings. A task that serves no kind, such as the post summary, keeps its prompt here.
- `AgentKindAdmitter` is what `service` does with a message, `AgentKindExecutor` what `workflow` runs; both build the same Motoko agent.
- `conversations.ts` opens Motoko's store and live channel, once per process.
- Generic session orchestration stays in `@chia/services`; prompts, tools and policies stay in each agent-kind package.
- Keep app adapters thin and keep app imports out of this package.
- Load kind implementations and heavy provider dependencies dynamically where the host boot path would otherwise import them eagerly.
