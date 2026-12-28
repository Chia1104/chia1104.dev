# Agent architecture and run flow

> Status: as-built
>
> Last updated: 2026-12-28
>
> 中文版：[docs/agent-architecture.zh.md](./agent-architecture.zh.md)
>
> Related: [RAG architecture](./rag-architecture.md), [workflow deployment](./workflow-deployment.md)

This document starts with the system boundaries, then follows one message through admission, durable execution, approval and streaming.

## 1. System overview

[Motoko](https://motoko.chia1104.dev) runs the agents. Its durable runtime (`@chia1104/motoko-durable`) owns the conversation, the model and tool loop, approvals, retries, compaction and the event stream, and keeps all of it in Postgres. This repository supplies the agents, the host around them, and the driver that takes a session's steps. Models are reached through pi-ai.

Two agent kinds ship:

- `writing`: the dashboard's authoring agent, restricted to the configured operator.
- `public`: the public site's reading agent, available to guest sessions.

```mermaid
flowchart TB
    UI[apps/dash or apps/www<br/>agent-elements] --> API[packages/services<br/>oRPC agent service]
    API --> SVC[apps/service<br/>admits and reads]
    API --> WF[apps/workflow<br/>drives]
    SVC --> M[Motoko durable runtime]
    WF --> M
    WF --> KIND[agent-writing or agent-public]
    KIND --> CONTENT[agent-content<br/>shared read tools]
    M --> PG[(Postgres<br/>motoko and agent schemas)]
```

| Layer                       | Owner                                                | Responsibility                                                         |
| --------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------- |
| Conversation and execution  | Motoko                                               | Messages, runs, tool calls, approvals, compaction, events              |
| Transport and orchestration | `packages/services`, `apps/service`, `apps/workflow` | Auth, oRPC, quota, workflow control and host ports                     |
| Host bindings               | `@chia/agent-host`                                   | Kinds, configuration, credentials, quota, tasks, usage                 |
| Runtime support             | `@chia/agent-runtime`                                | Models, tool definition, telemetry, live channel, what clients may see |
| Shared content              | `@chia/agent-content`                                | Read-only blog tools, `ContentReadPort` and `ProfileReadPort`          |
| Domain                      | `@chia/agent-writing`, `@chia/agent-public`          | The agent, its prompts, tools, tiers, model policy and domain ports    |
| Client                      | `@chia/agent-elements`                               | Session store, queries and shared chat UI over `@chia1104/motoko-wire` |

## 2. Agent kinds and host boundaries

`agent.session.kind` is the persisted domain discriminator. Session requests resolve it from the database; client input may only confirm it. A caller cannot run an existing session through another kind's tools.

A kind is one `AgentKindDefinition` in `@chia/agent-host`, extended per process:

- `AgentKindAdmitter`, in `apps/service`, adds `admit`: it validates attachments, screens the message, and renders what the kind knows into the context the model reads with it.
- `AgentKindExecutor`, in `apps/workflow`, adds `prepareRun`: it builds the agent with the instructions of now, binds the ports, and returns an optional `settle` for the kind's bookkeeping.

Both processes build the same Motoko agent, so tools, labels and tiers agree. Only the executor's carries instructions and ports.

The oRPC context receives an `agentFactory` built from eager `minTier` values and dynamic definition loaders. Guards can reject callers before loading a domain package or provider SDK. Dynamic imports provide module caching; the factory keeps no definition registry or service cache.

`AgentKindService` contains only behavior shared by every kind. A future kind-specific procedure gets its own `agent.<kind>.*` contract and port rather than widening the generic service.

### Access model

Every agent route resolves a `CallerTier` (`@chia/auth/tier`). Kind and session guards compare that tier with the kind's floor and verify ownership. The floor is the definition's `minTier` raised by the operator's `kind_config.min_tier` override; an override can never lower it, so a kind is never opened wider than its code was written for.

| Kind      | Definition floor | Content visibility                                | Mutable domain state    |
| --------- | ---------------- | ------------------------------------------------- | ----------------------- |
| `writing` | `Root`           | Configured author's drafts and published content  | Shared draft and memory |
| `public`  | `Guest`          | Configured author's published content and profile | Reader reports          |

`auth.session` carries `access`: the session's own tier, its dashboard level and the floor of every hosted kind. Frontends decide what to render from it; guards never read it and grade the caller on every request.

The generic layer does not carry an admin identity. The writing binding reads the configured author when its content port needs it; the public binding never receives that identity or a write-capable port.

The public kind has the shared content-read tools and no approval tier, memory or draft; web access is a grant described below. Without a key of their own a visitor may run only the model pinned as the kind default; a visitor who brought a gateway or vendor key may pick any model that key reaches, because they pay for it. Its run limits bound tool calls, rounds and time.

`admit` screens a typed message before the session has it. The public kind grades the visitor's words and any selected text through the `GuardProvider` seam (`@chia/ai/guard/provider`, off unless `GUARD_PROVIDER` is set): a message at or above `GUARD_THRESHOLD` as an injection attempt or an inappropriate request is refused with `UNPROCESSABLE_CONTENT` and never stored, so it cannot steer a later run. The screen fails open after three seconds; the kind's blast radius is bounded by its ports and quota, not by the guard. Thresholds and question wording change only with a `guard-eval` run before and after.

The host grants the public kind `WebPort` only when the operator's `webAccess` is on, a guard provider is configured and the session's owner is a signed-in account, never a guest. Its `web_search` and `fetch_url` are the kind's own, not the writing kind's: a page is read only if this run's search returned it, so neither a visitor nor an injected page can aim a fetch at a URL of their choosing; searches and pages are capped per run because Firecrawl requests are outside the usage ledger; results and pages pass `checkDocument` before the model reads them and are withheld when flagged or when the guard fails; what passes is quoted between a random boundary as untrusted text. Chat markdown renders a model-emitted image as a confirm-first link, since an image would otherwise load its URL unasked.

The grant is checked twice: a message withholds the tools it does not offer, and a run gets only the ports it was granted.

A signed-in owner also gets `ReportPort`, bound to that owner and session. `report_issue` files one `feed_report` row per run against a published post: the passage, the reader's claim, the model's assessment and the corrected wording when either could give one, all stored as quoted text the operator reviews. It changes nothing a visitor reads, and a reader may file a bounded number of reports per day. A guest's prompt says corrections need a signed-in visitor instead of carrying the tool. Filing a report starts a workflow that runs the `report.triage` task, a tool-less call on the house model that stores a verdict and exact replacements checked against the published body, then emails the operator in plain text. Neither step touches the draft; a failed triage still sends the email.

## 3. State

An `agent.session` row says whose a session is and how it runs. The conversation is Motoko's.

```text
agent.session                 owner, kind, settings, and where the conversation is
agent.writing_session         the writing kind's extension row
agent.writing_session_draft   the shared drafts a session has worked on, each with the revision it last saw
agent.memory                  cross-session memory
agent.kind_config             operator kind overrides
agent.task_config             operator task overrides
agent.usage_ledger            provider-call cost ledger
agent.quota_config            quota and running-run limits
motoko.*                      conversations, created by Motoko's own migrations
```

Each session has a Motoko instance of its own, named by `agent.session.instance`, with one Motoko session in it, `conversation_id`. Ownership therefore stays on our row: signing in moves a guest's sessions without touching Motoko, and a rewind swaps the conversation under a session that keeps its id.

`running_since` marks a session whose run was admitted and has not stopped. It serves the running cap and `usage.me` only; Motoko decides whether a session is busy. Admission sets it, the driver clears it while it still reads what the driver saw, and a mark older than thirty minutes is ignored.

`db:migrate` runs our migrations and then Motoko's. Both processes read both schemas, so migrate before either deploys.

## 4. One message

```mermaid
sequenceDiagram
    participant UI as Client
    participant API as oRPC agent service
    participant M as Motoko
    participant WF as agentSessionWorkflow
    participant STEP as advanceAgentSessionStep

    UI->>API: sessions.events (stays open)
    UI->>API: sessions.submit
    API->>API: quota, model, admit, running cap
    API->>M: submit, durable once it returns
    M->>WF: start the driver
    API-->>UI: accepted
    loop until nothing is left to do
        WF->>STEP: advance
        STEP->>M: one model request or tool call, committed
        M-->>UI: events
    end
```

### Admission

`submit`, `approve`, `continue` and `compact` pass the same checks: the weekly quota, a model this caller may use, and a free slot under the running cap. A message is refused while a run is going or waits for the operator. The settings a session runs with (model, thinking level, round and tool-call limits, tools) go in with each message, so a session that names no model follows the kind's default as it is now.

A message is stored as the operator typed it, with a `context` that only the model reads, after the words: a `<context-…>` block with the clock, the state of the drafts, saved memories and lessons, and what the attachments quote, then a `<command-…>` block with what a slash command stands for. The tags of a message share a random suffix, so text quoted from a reader or a page cannot close or forge one. `details` keeps the labelled attachments for clients. The context stays with its message, so every request extends the one before it and the provider's prompt cache keeps hitting. Stable text (rules, skill index, approval posture, the author's profile) is the agent's instructions, built per step; Motoko sends the model only what changed in it.

`requestId` makes a submission idempotent, and sending the same one again restarts a driver that was lost.

### The driver

Whatever gives a session work starts one `agentSessionWorkflow`. It calls `advance` through `advanceAgentSessionStep` until Motoko answers `done` or `park`, and sleeps when Motoko asks to wait before a provider retry. Every advance commits before the next, so the step is retried freely and a crash loses at most the request in flight. A tool that was cut off runs again only when it is declared `replay: "safe"`; the model is told about any other. Two drivers of one session commit no step twice, but may send one request twice, so a run is given one.

The step loads the row, the kind's configuration and the caller's keys, asks the kind to `prepareRun`, and records what each request cost. When the run stops it lets the kind `settle`, logs how a failed run ended, and clears the running mark. A session title is generated in a step of its own beside the first run.

A process that dies leaves its workflow run to be picked up when the World's lease expires. Stop does not wait for that: the driver it starts ends the run within seconds.

### Run limits

| Limit          | Result when reached                                                  |
| -------------- | -------------------------------------------------------------------- |
| `maxToolCalls` | Later calls do not run and the model is told to answer from results. |
| `maxTurns`     | The run ends as `budget_exhausted` after that many tool rounds.      |
| `maxRunMs`     | The run ends once its requests and tool calls took this long.        |

A run that ended without an answer can be carried on with `sessions.continue`.

## 5. Approval and stop

A tool's tier decides whether it needs approval, in the agent's policy. A gated call first passes the tool's `check`, which refuses what the operator should not be asked about, then parks the run: the driver ends and nothing waits in memory. The decision is stored once and starts a driver, which runs the call or hands the model the operator's comment. Tiers on the session's `auto_approve` run without asking; the row is read as each call arrives.

`commit_draft` names the draft revision it commits. The operator approves that revision, so a draft edited meanwhile is refused when the approved call runs, and the apply service checks the content hash again under the row lock.

`sessions.abort` marks the run and tells the process that drives it, which cancels the provider request and the tool's signal and keeps the reply as far as it streamed. The driver a stop starts gives a request in flight three seconds to end the run itself, then ends it, because the run's own driver may have died. It carries the running mark of the run it stops, so it leaves a newer run to that run's driver.

## 6. Events and streaming

Clients follow a session with `sessions.events` for as long as it is on screen. The first batch is the conversation up to now, later ones are live, and each carries a cursor to resume from. Events are Motoko's (`@chia1104/motoko-wire`); the client folds them with `applyEvent`, and history and live events fold alike.

`presentEvent` is what stands between a stored event and a client: Motoko's `publicEvent` puts its own words in place of provider, host and tool error text, a failed run carries an `AgentErrorKind` as its `code`, and tool `details` are clipped. The provider's words reach the log through the driver's `onReport`.

Live events cross from `workflow` to `service` over Postgres NOTIFY (`createPostgresLiveChannel`), batched while a notification is in flight. A notice that is lost costs nothing durable: readers go back to the store. A cursor names its conversation, so a client that resumes after a rewind gets `stream:reset` and starts over.

## 7. Compaction, rewind and forks

| Operation | Behavior                                                                                                       |
| --------- | -------------------------------------------------------------------------------------------------------------- |
| Compact   | Motoko summarises the older part on the session's model, when the context nears the window or on request.      |
| Rewind    | Imports the history before a message into a new instance and points the session at it; the old one is deleted. |
| Fork      | Imports the history up to a message into a new session. Kind state is copied through `state.fork`.             |

Rewind and fork read an instance's export, which Motoko gives only for a settled session, so both are refused while a run is going or waits.

Kind state is not versioned with the conversation. Rewinding keeps the current drafts; forking copies the session's draft references, so both sessions keep working on the same shared rows.

## 8. Identity, models and usage

### Guest identity

Passing the captcha creates a real user row for a guest (`is_anonymous`, no email). That row can own sessions and usage. When the guest signs in with a provider, `adoptGuest` moves those records with `transferAgentOwnership` before the guest row is removed, so authentication does not reset quota.

Routes using the normal session guard still require a signed-in account. Agent routes opt into guest callers through `callerPolicy`.

### Models and credentials

A model ref names a provider and that provider's id (`vercel-ai-gateway` + `anthropic/claude-sonnet-5`, or `anthropic` + `claude-sonnet-5`), so it also names who pays. The gateway runs on the house key or, when the caller brought one, on their gateway key; a native provider exists only on the caller's own key. Nothing is inferred from which keys happen to be present.

`Models` is created per caller and step from the request's credentials, and every policy decision receives the same credentials as key presence (`AgentModelAccess`). Native providers are registered only when that caller supplies the key. The step checks the kind's model policy again against the keys it holds before each request, so a model chosen on a caller's key never runs on the house's. `service` never decrypts a key: it passes the ciphertext on with the driver it starts, and only the step reads it.

Each domain owns its model policy, decided per ref and caller. One-shot tasks run on the house gateway key, never on a caller's key.

A session row names a model only when the caller chose one. `null` columns mean the session follows the kind's effective default, read per message, so a default is never copied onto a row and an operator's change reaches every unpinned session on its next message. A message is refused while the session pins a model the catalogue or the caller's keys no longer serve, and the client offers another choice.

### Usage ledger and quota

Every billed provider call creates one `agent.usage_ledger` row, including runs, compaction, titles and lesson extraction. Cost is stored in integer micro-dollars with the provider ID and a `credential_source` (`house`, `byok-gateway`, `byok-native`), so house spend and BYOK spend remain one ledger with different filters. Quota counts `house` rows only; the provider ID never decides who paid. Ledger rows survive session deletion.

Usage recording is best-effort and outside the response critical path. A failed ledger insert is logged and loses at most one call in the user's favor.

`Root` is unlimited. Other tiers share a weekly house-spend allowance and a running cap. Quota is checked before accepting any model call; whatever starts a run also takes a per-user advisory lock before counting the caller's other running sessions.

The limit is soft: a call may start while allowance remains and exceed it by at most that run's bounded cost.

## 9. Writing domain and memory

The writing kind composes host-owned ports:

| Port          | Responsibility                                      |
| ------------- | --------------------------------------------------- |
| `ContentPort` | Read author content, apply the draft, publish.      |
| `WebPort`     | Search and fetch through Firecrawl.                 |
| `GitHubPort`  | Read the repositories the kind config allows.       |
| `MemoryPort`  | Persist and retrieve cross-session memory.          |
| `DraftStore`  | Read and write the author's shared drafts with CAS. |

Only commit-tier tools write live feed data and require approval. Draft and memory writes are reversible. Destructive deletion and image upload are not agent tools.

Web search returns snippets; `fetch_url` performs one page scrape and records the page through `MemoryPort`. The model sees a bounded head of the page; a cut result names the source memory and the heading paths it did not fully show, so the rest is read with `get_memory` instead of a second fetch. Host ports receive the call's abort signal. There is no direct outbound fetch in the domain package.

### Connectors

A connector is one external system the agent reads: a port in `@chia/agent-writing/ports`, a required key under `WritingToolContext.connectors`, a tool group named after it, and the operator's scope for it in the kind config. There is no connector registry; adding one is adding a port, and the host cannot prepare a run until it binds it. GitHub is the first: the `github_*` tools read only the repositories listed in `githubRepos`, the host port enforces that allowlist before any request, and a ref resolved in a step stays pinned to its commit for the rest of it so trees and files agree and citations carry a sha. The Octokit instance comes from `@chia/integrations/github/client` with the token as an option; only `apps/workflow` holds it.

### Shared draft

`feed_draft` is the working copy of one post, shared by the dashboard editor, the MCP tools and the writing agent. A feed has at most one draft; a draft without a feed is a post not yet created. `feed` rows change only when a draft is applied, so draft writes never start feed indexing.

Every write runs in one transaction that locks the draft row, and is guarded field by field rather than on the draft's revision: a patch carries what the caller last saw of each field it writes, a field still holding that value is written, one already holding the new value is left alone, and one holding anything else rejects the whole patch with `CONFLICT`. A write therefore lands beside another writer's change to a different field or locale. The editor sends bodies as exact edits derived from its own diff, placed against the current text, so two changes to different paragraphs of one body both land; it carries its local edits onto whatever the draft holds after a save, a watched change or a rejected write, and asks the operator only about a field both sides changed. A caller that cannot name a base, such as the MCP update tool, guards the whole call with `expectedRevision`. The agent's `edit_draft_content` and `replace_section` are string replacements matched under the lock against the current body, exactly first and then ignoring whitespace at line edges and typographic quote or dash style (`MatchMode` in `@chia/utils/text`), never by word content; a section is addressed by the heading path `@chia/ai/embeddings/markdown` derives from the parsed body; `write_draft_content` is guarded by what the model has seen of each field, where a read replaces that view and a write adds only what it wrote, so it fails instead of overwriting an operator edit the model never read. `feed_draft.content_hash` names what the draft holds, while `revision` only orders writes. `feed_draft_revision` rows are immutable snapshots of two kinds. Applying a draft is the commit: the row is written in the transaction that writes the feed, `feed_draft.applied_revision_id` points at it, and a draft has unapplied work while its hash differs from that commit's. Apply, restore and discard act on an `expectedHash`. Safety points are what the write path keeps by itself: the state a write replaces is kept when the writer changes hands, when the newest row is older than ten minutes, or before a whole-draft replacement, so between two consecutive rows only the later row's author wrote. Unpinned safety points are capped per draft; commits and pinned rows are never pruned.

The agent is not bound to a draft. Every draft tool takes a `draftId`: `list_drafts` and `open_draft` find or create one, and the operator hands one over as a prompt attachment (`{ type: "draft", id }`). The kind's `admit` validates attachments before the message is stored, renders them into its context and labels them in its `details`. On the client, `@chia/agent-elements/context` is where a host page registers what it has open; the session store attaches those records to every prompt, suggestion and slash command, so the model sees the open draft whichever way the operator started the turn.

### Selections

`agentAttachmentInputSchema` in `@chia/agent-runtime/attachment` is the one definition of what a prompt may carry: a `draft` by id, a published `feed` by id and locale, a reader `report` by id, or a `selection` holding the selected text (capped at 4000 characters) and its source. The post page provides its `feed` for as long as it is mounted, the way the editor provides its draft, so every prompt sent beside a post carries it and the model treats a question that names nothing else as being about that post. A source is a draft with locale and line range, from the editor, or a published feed with locale and heading trail, from the public site. Which of these a kind admits is that kind's `admit`: the writing kind takes drafts the caller owns and records them against the session, and reports, whose status it leaves to the operator so asking about one never queues it for resolution; the public kind takes published feeds and selections from them, and refuses an unpublished id. Each kind quotes the text for the model with where it came from, so the writing model can pass it byte-exact to `edit_draft_content` and the public model can read the section through `get_post`. The selected text is not checked against the row: the editor flushes its autosave before sending, and the model re-reads the draft anyway.

On the public site, `@chia/agent-elements/selection` measures a DOM selection and floats the trigger and menu; with a coarse pointer the trigger sits at the bottom of the viewport instead, clear of the native selection toolbar. The menu offers fixed questions only, because a guest's weekly allowance is small and the passage plus a known question is what the model needs. The editor adds its entries to Monaco's own context menu under an `editorHasSelection` precondition, so nothing floats over the text: presets that send a turn, and one that attaches the selection for the operator to ask about in the composer. An action either provides the selection as a one-off context item (`once`, withdrawn after the next prompt carries it) or files an `AgentContextRequest` on the context store. The session mounted under the same `AgentContextProvider` sends a pending request as soon as it can prompt, which is how a page can start a turn while the drawer is still closed or the session still hydrating. The same host receives the session's `tool:start` and `tool:end` events through `onToolEvent`, which is how the editor shows what the agent is doing to an open draft and refreshes it when a draft-tier call settles; `feeds.draft:watch` over Postgres NOTIFY remains the authority on the row, because MCP clients and sessions that are not mounted write it too.

`agent.writing_session_draft` records each draft a session has worked on and the highest revision it was shown, by a message's context or by a tool. The next message's context lists the session's recent drafts and, per draft, the fields that differ from the newest state kept at or before that mark as operator edits, so the model re-reads before editing. A writer changing hands keeps the state it takes over, so a draft the agent wrote last is compared from exactly where it left it. Discarding a draft deletes it and its session rows; a tool call that still names it gets a not-found error.

### Memory lifecycle

`agent.memory` stores:

| Kind     | Meaning                                  | Activation                      |
| -------- | ---------------------------------------- | ------------------------------- |
| `source` | A page read by `fetch_url`, keyed by URL | Active immediately              |
| `fact`   | A cited conclusion saved by the model    | Active immediately              |
| `lesson` | A writing preference the operator taught | Pending until operator approval |

Every memory write goes through `packages/services/memory/write.service.ts` and schedules RAG indexing when needed. Only live, active memory is indexed. See [RAG architecture](./rag-architecture.md#6-agent-memory-resource).

A source records every fetch in `fetched_at`, while its `updated_at` moves only when the page's content does. A fact shares its source's `source_url`, and is stale once that source's `updated_at` is later than its own: staleness is derived at read time, never stored. Both reach the model on every hit and read, so it knows how old a page is and when a fact must be checked again. Nothing re-fetches on a schedule; a change is noticed only when some turn fetches the URL again.

Facts and sources reach the model only through visible `search_memory` and `get_memory` tool calls. A message's context lists bounded identifiers for memories saved in the current session. Active lesson titles are always included because they are standing preferences.

A lesson has two authors and one gate. The model proposes one while it works with `propose_lesson` when the operator corrects it, declines a commit with a reason or states a standing preference; `memoryConsolidationWorkflow` proposes the rest afterwards. Both land as `pending`, and unreviewed model output never becomes a standing prompt instruction. A proposal may supersede an active lesson; approving it archives the one it replaces in the same transaction, so two versions of a preference never stand in one prompt, and is refused when another approved revision already replaced that lesson. A proposal that revises a pending lesson replaces it at once: the pending row is archived and the revision inherits what it superseded and its reinforcements, so one proposal per preference waits for review. Pointing `supersedes` at anything else is refused with what to do instead. When a later session's feedback repeats a pending lesson the run reinforces it instead of adding one, and the review queue orders by that count.

The workflow is incremental. `agent.writing_session` keeps the event cursor and time the last run read up to; a run reads operator messages and assistant prose after that cursor, plus what the operator changed in the shared drafts since that time, read as line diffs between consecutive kept states and the draft as it stands, excludes tool results and message contexts, and moves the mark with a compare-and-set on the values it read before it writes a proposal, so two runs that overlap on one session write one set. The writing kind's `settle` schedules a run after every answer: at once when the run committed, otherwise after an idle delay, cancelling the one the previous answer left waiting so one waits per session. `feeds.draft:apply` starts a run for every session that worked on the draft, so a commit from the editor or MCP also closes the loop. The dashboard can start one by hand.

### Content visibility

Visibility is fixed when the host constructs `ContentReadPort`:

- `author` can read the configured author's drafts and published content.
- `public` can read only published content and cannot widen that filter.

The public kind receives the public port and never receives content write capabilities; `WebPort` and `ReportPort` reach it only through the grants in §2. Its `ProfileReadPort` is built the same way: the host lists only the configured author's published profile rows, and the kind renders them into the system prompt rather than exposing a tool.

## 10. Operator configuration

Three override sources are stored separately:

| Source                | Row                  | Controls                                                |
| --------------------- | -------------------- | ------------------------------------------------------- |
| Agent kind definition | `agent.kind_config`  | New-session defaults and kind-specific preferences      |
| `AGENT_TASKS`         | `agent.task_config`  | Model, prompt and exposed parameters for one-shot tasks |
| Quota defaults        | `agent.quota_config` | Weekly allowance, time zone and running cap             |

House model ids are written once, by role, in `@chia/ai/house-models`; kinds and tasks reference a role through `houseModel`. Kind defaults are copied when a session is created; later edits do not mutate existing sessions. The effective default model of a kind is also the model a keyless caller of that kind may run, so pinning it in the dashboard is the operator's cost boundary. Kind `config` is loaded for every message and step, so preference changes apply at once. Safety boundaries such as tool tiers, approval requirements, run limits and model policies remain in code.

Tasks cover title generation, lesson extraction, post summaries and report triage, always on the house catalogue. Compaction is not a task: Motoko runs it on the session's model.

Admin writes are validated against their code definition before persistence. API views return `default`, `override` and `effective` values so the dashboard does not reimplement resolution rules.

## 11. Adding an agent kind

1. Add `@chia/agent-<kind>` with a `defineAgent`, its prompts, tools (`defineAgentTool`), run limits, model policy and domain ports. Compose `@chia/agent-content` when it reads the blog.
2. Add an extension table only when the kind has persisted state.
3. In `@chia/agent-host`, write its definition with `admit` and `prepareRun`; register any one-shot tasks in `AGENT_TASKS`.
4. Bind it in `apps/service/src/agents/` and `apps/workflow/src/agents/` with matching `minTier` values and dynamic loaders.

## 12. Reference map

| Concern                              | Location                                                                                                 |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Models, tools, events, live channel  | `packages/agent-runtime/src/`                                                                            |
| Shared content tools                 | `packages/agent-content/src/`                                                                            |
| Writing and public domains           | `packages/agent-writing/src/`, `packages/agent-public/src/`                                              |
| Kind definitions, quota and tasks    | `packages/agent-host/src/`, `apps/service/src/agents/`, `apps/workflow/src/agents/`                      |
| Generic oRPC agent service           | `packages/services/agent/`                                                                               |
| Driver                               | `apps/workflow/src/workflows/agent-session.workflow.ts`, `apps/workflow/src/steps/agent-session.step.ts` |
| Database schema and Motoko migration | `packages/db/src/schemas/agent.schema.ts`, `packages/db/migrate-motoko.ts`                               |
| Shared client                        | `packages/agent-elements/src/`                                                                           |
