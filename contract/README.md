# Contract harness

A live, engine-backed check that this SDK's worker produces correct durable
behavior. It catches the class of bug that unit tests, type-checks, and builds
cannot: a worker that silently does not run, mis-reports a task failure, or
swallows a control signal. Those only show up when a real worker runs against a
real engine, so this harness makes that check repeatable.

It is one part of a cross-SDK contract suite. The scenarios and their judgement
are sdk-core's: `verify/scenarios.json` in sdk-core holds every scenario, and
orcher-verify (sdk-core's `verify/`) runs them against this SDK's worker. The
workflow catalog is named identically across the TypeScript, Python, and Rust
SDKs, so one catalog and one judge check every worker.

## Layout

- `catalog.ts`: the shared workflow and task catalog this worker serves (the
  functional `task()` / `workflow()` API), by the names `verify/scenarios.json`
  uses. Each workflow returns a JSON result describing the durable behavior it
  observed.
- `run.ts`: the contract worker. orcher-verify starts it itself, once for
  each queue a scenario needs, as sdk-core's verify/README.md describes under
  "The worker command", and stops it with SIGTERM. It serves the catalog on
  `ORCHER_TASK_QUEUE`, runs no tasks with `ORCHER_CONTRACT_NO_TASKS=1`, and
  with `ORCHER_CONTRACT_WIRE_REPORT` writes, when stopped, whether its own
  wire measurements add up.
- `orcher-verify.rev`: the sdk-core commit orcher-verify is installed from.
  CI runs sdk-core's contract action at the same commit, and checks the two
  agree.
- `run.sh`: checks that an engine is reachable, installs orcher-verify, runs
  every scenario against this worker, then checks the wire reports
  (`check-wire-reports.sh`). It exits non-zero on any failure.
- `long_wait.ts`: a separate long-running check, described below.
- `replay-check.ts`: an engine-free replay of recorded activations against
  committed expected results (`replay/`), described below.
- `tsconfig.json`: config for `ts-node`.

To add a scenario, add it to sdk-core's `verify/scenarios.json` (the scenario
kinds and `known_gap` are described there and in sdk-core's `verify/README.md`),
add its workflow to `catalog.ts` and the other SDKs' catalogs, and move
`orcher-verify.rev`, and the contract action's commit in
`.github/workflows/ci.yml`, to the sdk-core commit that has it.

## Running

The suite runs in a namespace called `contract`, not `default`, because in
`default` a child workflow created in the wrong namespace cannot be told apart
from one created in its parent's. orcher-verify creates it if the engine
does not have it yet.

Set `ORCHER_NAMESPACE` to run somewhere else.

Start an Orcher engine with gRPC on `localhost:50051` (or set
`ORCHER_SERVER_URL`), with `ORCHER_DURABLE_TASK_FAILURE=true` in its
environment.

The worker-liveness scenarios (`task-outlives-heartbeat-timeout-without-heartbeat-code`,
`task-retried-after-its-worker-dies`, `task-timeout-on-last-attempt-reaches-workflow`)
need the engine to time out a silent task within seconds rather than after its
default minute. Start the engine with
`ORCHER_DEFAULT_HEARTBEAT_TIMEOUT_SECS=3 ORCHER_TIMEOUT_WATCHER_POLL_INTERVAL_SECS=1
ORCHER_TIMEOUT_WATCHER_GRACE_SECS=1`. At the defaults the first fails and the
others take a couple of minutes.

Build the SDK and its native module (`npm run build` in `packages/sdk`). Then,
from the repository root:

```bash
./contract/run.sh
```

`run.sh` installs orcher-verify from sdk-core at the commit
`orcher-verify.rev` names, under `ORCHER_VERIFY_ROOT` (default
`~/.cache/orcher-verify`), the first time it runs; it needs cargo, which
building the native module already does. Set `ORCHER_VERIFY` to an
orcher-verify binary to use that one instead.

### Writing catalog workflows

Inside a workflow, `ctx.executeTask()` pauses the workflow by throwing a
`WorkflowError` with `code: 'WORKFLOW_SUSPENDED'` until the task completes. A
`try/catch` around `executeTask` (or `executeChildWorkflow`) must re-throw that
signal and handle only real task failures (`WorkflowError.taskFailed`, whose
`details.taskType` names the task). Swallowing it breaks durability. See
`catch_task_failure` in `catalog.ts`.

The worker is started with `worker.run()`, which returns once its worker host
has started and registered it; the host keeps polling in the background.

### Long-wait check

`long_wait.ts` checks that `handle.result()` can await a workflow that runs
longer than the server's 60s default result window. A result request without a
deadline gets that default, so the client must keep re-issuing its long-poll
until the workflow is terminal rather than failing while the workflow is still
healthy and running.

It is not one of the contract scenarios because it has to outlive that window to prove
anything, so a real run takes over a minute:

```bash
# Exercises the check (the workflow must outlive the 60s default window)
npx ts-node --project contract/tsconfig.json contract/long_wait.ts --sleep-secs 75

# Fast check that the harness itself works. Reports SMOKE and does NOT
# claim anything about the default window.
npx ts-node --project contract/tsconfig.json contract/long_wait.ts --sleep-secs 5
```

### Replaying recorded activations

`replay-check.ts` replays recorded workflow activations and checks the SDK still
answers each the way it did when the expected results were recorded. No engine
is needed. `replay/<corpus>/` holds activations recorded from this catalog with
`ORCHER_RECORD_ACTIVATIONS` (layout `<workflow>/<run>/<n>-activation.pb`; only
the activation messages are kept), and `expected.json` beside them what the SDK
answered each with, as the kernel turns that answer into what goes to the
engine. Each activation is resolved by the kernel into a `RunActivation`,
answered by `Worker.runActivation`, and the answer turned back by the kernel,
as the worker host does on a live worker.

```bash
npx ts-node --project contract/tsconfig.json contract/replay-check.ts
# For a change meant to alter what the SDK sends: rewrite expected.json
npx ts-node --project contract/tsconfig.json contract/replay-check.ts --bless
```

It needs the built SDK and native module (`npm run build` in packages/sdk), and
fails on any activation whose answer differs from its expected result or whose
workflow is not in the catalog. The `baseline` corpus's expected results were
produced while the worker still had its journal-reading path as well, and both
paths agreed on every activation.
