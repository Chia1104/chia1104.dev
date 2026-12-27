# `@chia/agent-runtime`

What every agent kind and host shares around Motoko, which runs the agents.

## Boundaries

- Motoko owns the conversation, the tool loop, approvals, compaction and the events. Extend it upstream rather than beside it: a second transcript, approval table or event schema here is a mistake.
- Kinds declare tools with `defineAgentTool`, which logs and traces each call and stores its details as JSON. Its `check` refuses a call before the operator is asked about it.
- An optional tool parameter is plain zod `.optional()`: Motoko offers the model `null` for it and drops that `null` before parsing. `.nullable()` keeps its `null`, for a field where `null` means something.
- `agentSubmission` is the only way a message enters a session, and `presentEvent` the only way an event leaves the service. A message's `context` and what an error said stay on the server.
- Browser and SSR bundles may import `attachment` and `types`; everything else is server-only.
- Model requests, tool calls and driver steps are traced with GenAI span names (`chat`, `execute_tool`, `invoke_agent`). Requests are traced only on `Models` from `createAgentModels`. Spans carry identifiers, models, usage and outcome, never prompts, outputs or tool arguments.
- Keep prompts, domain tools and kind policies out of the runtime.
- Read `docs/agent-architecture.md` before changing how a message is admitted, driven or streamed.
