# Upgrading

This file lists what changes for your code from one release to the next, and
what to use in place of anything deprecated.

## How deprecation works

- A deprecated item is marked `@deprecated` with what to use instead, so your
  editor strikes it through and says why. It is listed here and in the
  changelog.
- It keeps working for at least two minor releases and six months, whichever is
  longer.
- It is removed only in a major release. Before 1.0 that means a release that
  says so here; nothing deprecated is removed in 0.x without one.

## Unreleased

With engine ENGINE_VERSION and later, a workflow id starts only once. This
comes with the engine, not with this SDK: a start that sets no
`workflowIdReusePolicy` and uses an id an earlier run carried is refused with
a `WorkflowError` with code `WORKFLOW_ALREADY_EXISTS`, naming the earlier run,
however that run ended. Before, a closed id started again and ran the whole
workflow a second time. To go on with the earlier run, take a handle on the
id. To run an id again, say so on the start:
`workflowIdReusePolicy: WorkflowIdReusePolicy.AllowDuplicate`, or
`AllowDuplicateFailedOnly` to start again only if the earlier run did not
complete, or `TerminateIfRunning` to end an open run and start. Older engines know all these policies, so you can set
them before you upgrade the engine. Starts without a workflow id, schedules
and child workflows are not affected.

A workflow id used again in `TestWorkflowEnvironment` now follows the start's
reuse policy, as engine ENGINE_VERSION and later do. A start with no
`workflowIdReusePolicy` in its options uses an id only once: starting it again
throws a `WorkflowError` with code `WORKFLOW_ALREADY_EXISTS`, however the first
run ended. Before, the environment started it again and replaced its trace, so
a test could pass for a program the engine refuses. To run an id again, say so
as you would to the engine:
`{ workflowId: 'order-1', workflowIdReusePolicy: WorkflowIdReusePolicy.AllowDuplicate }`.
`AllowDuplicateFailedOnly` starts it again only if the run did not complete. A
running id is refused under every policy, `TerminateIfRunning` included,
because the environment cannot end a running workflow. Starts without a
`workflowId` get a new id each time and are not affected.

`ctx.waitForEventWithTimeout()` now says whether the event came: it resolves
to `{ arrived: true, value }` with the event's payload, or `{ arrived: false }`
when the deadline passes, typed as `EventWait<T>`. Before, it resolved to
`null` on timeout, which an event sent without a payload also gave, so a
workflow could not tell the two apart. Go's `arrived` flag and Rust's and
Java's optional value tell them apart the same way. Replace
`if (x === null)` with `if (!x.arrived)`, and read the payload from
`x.value`.

A client or worker given no `serverUrl`, `namespace` or `apiKey` now reads
`ORCHER_SERVER_URL`, `ORCHER_NAMESPACE` and `ORCHER_API_KEY`, before falling
back to `http://localhost:50051`, `'default'` and no key, as every Orcher SDK
now does. A value set in code always wins, and an empty one counts as not set,
so `new Client()` and a builder without `.serverUrl()` or `.namespace()` no
longer fail. To send no key while `ORCHER_API_KEY` is set, for example to a
second engine, pass `noApiKey: true` to the `Client` or the `Worker`, or call
`.noApiKey()` on the worker builder, which now also has `.apiKey()`. A key and
`noApiKey: true` together are refused. On the builder the last call wins, and
a blank key after `.noApiKey()` does not bring the variable back. If your
deployment sets these variables for something else, set the values in code.

A key is never sent in plaintext to another machine. So a worker or client on
an `http://` address of another machine, such as `http://engine:50051`, that
ran without a key before now refuses to connect when `ORCHER_API_KEY` is set.
Use `https://`, pass `noApiKey: true`, or set
`ORCHER_ALLOW_PLAINTEXT_CREDENTIALS=true` on a network you trust.

A worker whose code does not set `maxLiveRuns` now refuses an
`ORCHER_MAX_LIVE_RUNS` that is not a whole number of at least 0, naming the
variable. Before, such a value meant 0 without a word.

Every length of time is now a `Duration`, as in Go, Java and Rust. A bare
number had no unit: `timeout: 30` on `task()` was 30 milliseconds, and nothing
in the number said so. Anything that takes a length of time now refuses a
number with a `TypeError` that says to pass a `Duration` (a string such as
`'5m'` is pointed at `Duration.from('5m')`). Names ending in `Ms` or `Seconds`
lose the suffix, and values the SDK gives back are `Duration`s too. The
`DurationInput` type is gone; use `Duration`.

| Before                                                                                                                                                                                   | Now                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `task({ timeout: 30_000, heartbeatTimeout: 10_000 })`, `@Task({ ... })`                                                                                                                  | `Duration.fromSeconds(30)`, `Duration.fromSeconds(10)`                                                                              |
| `@Workflow({ timeout })`, `@Update({ timeout })`, `@Operation({ timeout })`, `@Query({ cacheTtl })` as numbers                                                                           | the same names, as `Duration`s                                                                                                      |
| `ctx.sleep(5000)`, `ctx.waitForEventWithTimeout(name, 5000)`, `.timeout(5000)` and the other chained call options as numbers                                                             | `Duration.fromSeconds(5)`                                                                                                           |
| `ctx.createSession({ creationTimeout, executionTimeout })` as numbers                                                                                                                    | `Duration`s                                                                                                                         |
| `ctx.registerQueryHandler(name, fn, { cacheTtl: 60000 })`                                                                                                                                | `{ cacheTtl: Duration.fromMinutes(1) }`                                                                                             |
| `ctx.time.elapsed()` (a number), `elapsedSecs()`, `startTimeMs()`, `hasElapsed(ms)`, `remainingMs(ms)`, `remainingSecs(s)`                                                               | `elapsed()` (a `Duration`), `startedAt()`, `hasElapsed(duration)`, `remaining(timeout)`                                             |
| `retryPolicy: { initialInterval: 1000, maxInterval: 60000 }`, `exponentialRetryPolicy(n, 1000, 60000)`                                                                                   | `Duration.fromSeconds(1)`, `Duration.fromMinutes(1)`                                                                                |
| Start options `workflowExecutionTimeout` etc. as numbers; the old `workflowTimeout`, `runTimeout`, `taskTimeout`                                                                         | `Duration`s; the old names are removed                                                                                              |
| `ChildWorkflowOptions.executionTimeout` (a number)                                                                                                                                       | `timeout`, a `Duration`                                                                                                             |
| `handle.stream(name, { waitMs: 60000 })`                                                                                                                                                 | `{ wait: Duration.fromMinutes(1) }`                                                                                                 |
| `handle.resultWithTimeout(5000)`, `cancel({ cleanupTimeout: 30000 })`, `QueryOptions.timeout`                                                                                            | `Duration`s                                                                                                                         |
| `new Client({ timeout: 180000 })`                                                                                                                                                        | `timeout: Duration.fromMinutes(3)`                                                                                                  |
| `WorkerOptions` `shutdownGraceTime`, `forceShutdownTimeout`, `workflowPollInterval`, `taskPollInterval`, `heartbeatInterval` as numbers, and the builder's methods of those names        | `Duration`s                                                                                                                         |
| `pressureLimits: { maxLoopDelayMs: 200 }`                                                                                                                                                | `pressureLimits: { maxLoopDelay: Duration.fromMilliseconds(200) }`                                                                  |
| `new RateLimitedError(retryAfterMs)`, `.retryAfterMs`                                                                                                                                    | `new RateLimitedError(Duration.fromSeconds(n))`, `.retryAfter`                                                                      |
| `WorkflowError.timeout(ms)`, `TaskError.timeout(ms)`, `TaskError.heartbeatTimeout(ms)`                                                                                                   | a `Duration`                                                                                                                        |
| `ctx.heartbeatTimeout()` in a task, `ExecutionTimeoutError.timeout`, `ExecutionResult.duration`, `WorkerStats.uptime`                                                                    | `Duration`s                                                                                                                         |
| `describe()`: `config.executionTimeoutSeconds`, `runTimeoutSeconds`, `defaultTaskTimeoutSeconds`, `retryPolicy.initialIntervalSeconds`, `maxIntervalSeconds`, `executionDurationSeconds` | `executionTimeout`, `runTimeout`, `taskTimeout`, `retryPolicy.initialInterval`, `maxInterval`, `executionDuration`, all `Duration`s |
| Testing: `testEnv.advanceTime(5000)`, `controller.advance(5000)`, `createTimer(5000, fn)`, `controller.sleep(5000)`                                                                      | `Duration.fromSeconds(5)` in each                                                                                                   |
| Testing: `resolvesAfter(value, 5000)`, `rejectsAfter(error, 5000)`, `withTimeout(5000)`, `waitForStatus(status, 5000)`, `TestEnvOptions.timeout`                                         | `Duration`s                                                                                                                         |
| Testing: `trace.duration`, `TimerExecution.duration`, `TaskCall.duration`                                                                                                                | `Duration`s                                                                                                                         |
| Testing: `assertWorkflowDuration(trace, 100, 500)`, `assertTaskCallDuration(call, 100, 500)`, `toHaveDurationBetween(100, 500)`                                                          | `Duration`s for the bounds                                                                                                          |

Environment variables such as `ORCHER_MAX_LIVE_RUNS` keep their names.
`retentionDays` stays a whole number of days, as Go's `RetentionDays` is.

## 0.8.0 to 0.8.2

Workers take interceptors, which wrap every workflow, task attempt and actor
operation they run, as in the other Orcher SDKs: `interceptors` in
`WorkerOptions`, or `WorkerBuilder.interceptor()`. `loggingInterceptor()` logs
when each workflow run, task attempt and operation starts and ends, with its
duration in seconds. A run is logged once however often it is replayed, and
inputs and results are left out unless `logInput` or `logOutput` is set.
Nothing changes for a worker without interceptors.

A failed task attempt is now logged as one warning, `Task failed: <task>
(task_id=..., attempt=N) error=...`, in place of an error with its stack. A
retried task fails on purpose before it succeeds, so the stack goes to the
logger's `debug`. With `loggingInterceptor()` on the worker, a failure the
interceptor has logged isn't logged again; a timeout, or a failure before the
task runs, still is. This is the line Go and Rust workers log.

This release builds on sdk-core 0.30.1. It refuses a workflow answer in which
two calls share a step, and waits a little before handing back an activation
it could not process, in place of handing it back at once. Workflows written
with this SDK never do the first, so there is nothing to change in your code.
With 0.30.1, a worker logs one start line at info and nothing per poller or
activation. A worker that fell back to polling goes back to the stream once
the stream opens again, trying after 30 seconds and then less often, up to
every 5 minutes. A query or update that a stopping engine took back is sent
again, and a missed actor heartbeat is sent again after a second.

`SessionOptions.maxConcurrentTasks` and `SessionOptions.heartbeatInterval` are
removed. Nothing ever read them: a worker's sessions share one session queue,
so a per-session limit can't be kept, and sessions send no heartbeats. Remove
them where you pass them.

A task call takes a retry policy of its own, as in Python, Go and Java:
`ctx.executeTask(task, input).retryPolicy({ maxAttempts: 5 })`. It replaces
the policy the task declared for that call. Nothing changes for calls without
one.

The core's log lines (from the worker host and the SDK core, in Rust) now go
to the worker's `logger`, or to the console when no worker runs: warnings and
errors only, and debug lines too with `ORCHER_DEBUG` set, as for the worker's
own lines. Before, they were printed to stdout at info level, and the binding
printed a line when it loaded. `RUST_LOG` still writes the lines it selects to
stderr, for debugging the native side.

## 0.7.0

`ctx.version()` is removed, along with the built-in `version` query and the
`version` field of the built-in `workflow_info` query. The value always read
"1.0.0", a workflow had no way to set it, and it played no part in replay. The
other Orcher SDKs have no such value.

- To name the code release a worker runs, set the worker's `versionId`.
- To change a workflow's code safely while runs are open, use `ctx.patched`.

### Parallel branches

Branches that run at the same time (`Promise.all`, `Promise.race`, calls
started and awaited later) now keep the same step ids on every replay, however
their results come back. Before, branches whose results were already in the
history went on in the order they were called in, not the order their results
came back in, so a replay could reach their next steps in another order than
the first run did. A step was then handed the result of another branch's step,
and the run could complete with the wrong inputs: with a few hundred branches
of two steps each, some were done twice and others not at all.

The worker now hands the workflow the history's results one at a time, in the
order the engine recorded them, and lets the code run as far as it can before
handing it the next, as the Go and Java SDKs do. Nothing changes in your code.

A run started before this release with two or more steps in each of several
branches at once may not replay under it, if its results came back in another
order from the calls. Such a run was already affected by the bug above.

## 0.6.0

The TypeScript SDK now uses the names the other Orcher SDKs use. Each old name
still works.

| Deprecated                                                                                                  | Use instead                                                                                                                |
| ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `ctx.executeChildWorkflow(name, input, { workflowId, taskQueue, timeout, parentClosePolicy, retryPolicy })` | `ctx.executeChildWorkflow(name, input).workflowId(..).taskQueue(..).executionTimeout(..).orphanPolicy(..).retryPolicy(..)` |
| `ctx.startChildWorkflow(name, input, { ... })`                                                              | `ctx.startChildWorkflow(name, input)` with the same chained options                                                        |
| `ctx.cancelChildWorkflow(id)`                                                                               | `await handle.cancel()` on the handle `startChildWorkflow` gives                                                           |
| `ctx.sendEventToChild(id, name, payload)`                                                                   | `await handle.sendEvent(name, payload)`                                                                                    |
| `client.getWorkflowHandle({ workflowId })`                                                                  | `client.getWorkflowHandle(workflowId)`                                                                                     |
| `client.getWorkflowHandle({ workflowId, runId })`                                                           | `client.getWorkflowHandle(workflowId).forRun(runId)`                                                                       |
| `client.actorRef(Actor, key)`                                                                               | `client.actor(Actor, key)`                                                                                                 |
| `WorkerBuilder.workflowPollInterval(..)` and `.taskPollInterval(..)`                                        | Nothing: they never had an effect, since workers hold long polls open. Remove the call.                                    |

New:

- `ctx.registerUpdateHandler(name, handler)` registers an update handler from
  the workflow's code, as `ctx.registerQueryHandler` does for queries. A
  handler registered with `@Update()` takes precedence over one of the same
  name.
- `handle.resultWithTimeout(..)` takes a `Duration` as well as a number of
  milliseconds.
- The client manages namespaces: `createNamespace`, `getNamespace`,
  `listNamespaces`, `updateNamespace`, `deprecateNamespace` and
  `deleteNamespace`.

Your code still builds as it is: `executeChildWorkflow` and
`startChildWorkflow` now return a call that you can chain options onto, and
awaiting it gives the same result as before. The child is started where the
call is made, so its place among the workflow's steps is unchanged for runs
already in flight.

```typescript
// Before
const receipt = await ctx.executeChildWorkflow<Receipt>('charge', order, {
  workflowId: `charge-${order.id}`,
});

// Now
const receipt = await ctx
  .executeChildWorkflow<Receipt>('charge', order)
  .workflowId(`charge-${order.id}`);
```

### Error codes

`isRetryable()` now says what sdk-core says, as in the Go and Java SDKs.

- It is false for a taken workflow id and for a run that failed, was
  cancelled, was terminated or timed out. It was true for all of these.
- Errors from a client call, such as `UnavailableError` or
  `UnauthenticatedError`, now have `isRetryable()` and a `retryable` field too:
  true for an unreachable or unavailable engine and a timeout, false for a
  refused key, a missing scope or an invalid argument.

Error codes and classes are unchanged.
