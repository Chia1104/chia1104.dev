# Workflow deployment

`apps/workflow` is the only durable-workflow executor and runs one replica. `apps/service` may scale independently.

## 1. Topology

```text
dash / www
    │
    ▼
apps/service (N replicas)
    │  WorkflowControl over private HTTP
    ▼
apps/workflow (1 replica)
    ├─ /.well-known/workflow/*   Workflow SDK executor
    ├─ /                         authenticated control commands
    ├─ /health
    └─ workflows and steps
             │
             ▼
shared PostgreSQL
    ├─ application tables
    ├─ workflow event log
    └─ Graphile jobs
```

Only `apps/workflow` creates the SDK World and runs its Graphile runner. `service` does not depend on the SDK.

| Operation                          | `apps/service`                                 | `apps/workflow`                                 |
| ---------------------------------- | ---------------------------------------------- | ----------------------------------------------- |
| Start, cancel, run status          | Sends authenticated `WorkflowControl` commands | Executes through `workflow/api`                 |
| Runner, startup recovery, shutdown | Never owns them                                | Starts and closes them through the Nitro plugin |

## 2. Network and configuration

`service` resolves `apps/workflow` with `withServiceEndpoint("/", Service.Workflow, { isInternal: true })`. Railway uses `INTERNAL_WORKFLOW_SERVICE_ENDPOINT`; there is no public or `NEXT_PUBLIC_*` endpoint. Do not expose workflow ingress publicly.

Both apps must agree on `INTERNAL_WORKFLOW_SERVICE_TOKEN`, at least 32 random characters.

`apps/workflow` owns the World and its worker settings:

```dotenv
WORKFLOW_TARGET_WORLD=@workflow/world-postgres
WORKFLOW_POSTGRES_URL=...
WORKFLOW_POSTGRES_JOB_PREFIX=...
WORKFLOW_QUEUE_NAMESPACE=... # when set
WORKFLOW_POSTGRES_WORKER_CONCURRENCY=10
WORKFLOW_POSTGRES_MAX_POOL_SIZE=12
```

Steps receive their database, provider and service credentials through `apps/workflow/.env.example`.

`apps/workflow` invalidates www's cache tags through the Vercel REST API with `VERCEL_TOKEN`, `VERCEL_TEAM_ID` and `VERCEL_PROJECT_ID`. An environment without them, such as beta, skips the call.

## 3. Why the runner is single-replica

The installed `@workflow/world-postgres` adapter has process-local coordination:

1. `world.start()` re-enqueues open runs without a cross-process idempotency key.
2. Replay and message deduplication live in memory. Graphile prevents duplicate claims of one job row, not duplicate jobs for one run.
3. Most steps assume one executor; no database claim protects them across processes. Agent sessions are the exception: Motoko commits each step of a run once, whoever takes it.

Running two workflow replicas can therefore execute the same run or side effect twice.

Multi-replica support requires, in order:

1. Producer and consumer separation.
2. Leader-only startup recovery with stable idempotency identities.
3. Postgres leases with fencing for replay and step execution.
4. Idempotency keys or an outbox for external side effects.

## 4. Deployment and shutdown

- Keep `numReplicas: 1` in `infra/railway/workflow.json`. Brief overlap during deployment is tolerated; steady-state overlap is not.
- A new `@workflow/world-postgres` version may ship migrations: apply them with `pnpm dlx --package @workflow/world-postgres@<version> bootstrap` against `WORKFLOW_POSTGRES_URL` before `apps/workflow` deploys.
- A new `@chia1104/motoko-*` version may ship migrations too; `pnpm db:migrate` applies them after ours. Run it before either app deploys, and deploy both together: they read and write the same conversations.
- A run replays only on the SDK major that created it. Let open runs finish, or cancel them, before deploying a new major.
- A run keeps the engine spec version it was created with. Once a release has created runs on a newer spec (5.13 creates spec 11), `apps/workflow` may not roll back below that release: older SDKs refuse writes to those runs.
- When migrating from an embedded runner, first deploy `service` without `workflow/nitro`, then start `apps/workflow`. The event log and queued jobs remain in Postgres during the gap.
- The Nitro plugin creates the Postgres World directly, registers it with `setWorld()` and calls `world.start()` at boot. Without `setWorld()` the runtime builds a second World whose queue starts inside the first request. Give the container enough termination grace for in-flight steps.
- Worker concurrency is per process. Keep the workflow pool at least `concurrency + 2`, and include it in the database connection budget.

## 5. Local development

`pnpm dev:service`, `dev:www` and `dev:dash` start `apps/workflow` on port 3008 beside `service`. `make init` copies compatible local environment files and the shared control token.
