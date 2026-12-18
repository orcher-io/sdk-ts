/**
 * Cross-SDK contract harness: the TypeScript worker, checked by orcher-verify.
 *
 * Starts a worker serving the shared contract catalog, then has orcher-verify
 * (sdk-core's `verify/`) run the shared contract scenarios against it: the
 * catalog and the judgement are sdk-core's, the same for every SDK. What
 * orcher-verify cannot judge from a client, because it needs workers of this
 * harness's own, is run here: the scenarios in `harness-scenarios.json`, and
 * the worker's own wire metrics.
 *
 * Usage (against an already-running engine on :50051):
 *   ./contract/run.sh
 *
 * Exits non-zero if any scenario fails.
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';

import { Client, Worker } from '@orcher/sdk';

// The catalog is imported for its named exports below. Importing it also
// self-registers its task()/workflow() handlers with the global
// registry, which the worker collects at start.
import {
  alwaysFail,
  alwaysFailRetried,
  catchTaskFailure,
  closeAccount,
  contractChild,
  declineCard,
  echo,
  echoTask,
  failingChild,
  parentCatchesChildFailure,
  failsFirstRun,
  parentRetriesChild,
  nonRetryableFirstRun,
  parentNonRetryableChild,
  parentStartsChild,
  parentTwoChildrenParallel,
  restartOnce,
  sleepOnce,
  taskInputRoundtrip,
  taskNonRetryableListed,
  taskFailureType,
  taskNonRetryableMarked,
  taskRetriesExhausted,
  taskTimeoutsEcho,
  taskUnlistedRetried,
  throttle,
  timeoutsEchoTask,
  typedFailure,
  reportAttempt,
  waitForEventEcho,
  waitForEventTimeout,
  parkedWorkflows,
  sleepPastHeartbeatTimeout,
  outliveHeartbeatTimeout,
  reportProgress,
  heartbeatFromCode,
  exitIfWorkerDoomed,
  crashMidTask,
  cancelSleep,
  cancelCleanupWorkflow,
  cancelSaga,
  cancelCleanup,
  cancelReserve,
  cancelRelease,
  cancelQueued,
  cancelQueuedCleanup,
  cancelQueuedTask,
  queuedTaskRan,
  queuedTaskWait,
  cleanupRan,
  exitIfWorkerDoomedOnce,
  taskTimeoutTerminal,
  sagaReserve,
  sagaCharge,
  sagaShip,
  sagaRelease,
  sagaRefund,
  sagaCompensationsRan,
  sagaStepFailure,
  sagaCompensateFailure,
  countedChild,
  childIdChangesOnReplay,
  taskAddedOnReplay,
  replayFirst,
  replayAdded,
  replayCounted,
  longActivation,
  falsyValue,
  falsyTaskResults,
  falsyResult,
  listTask,
  listInput,
  severalArgumentsTask,
  severalArguments,
} from './catalog';
import { spawn, type ChildProcess } from 'child_process';

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Structural match: every field in `expected` must be present and deep-equal in
 * `actual`. Extra fields in `actual` are ignored, so a scenario asserts only the
 * fields it lists. */
function jsonMatches(expected: unknown, actual: unknown): boolean {
  if (isObject(expected) && isObject(actual)) {
    return Object.entries(expected).every(([k, v]) => k in actual && jsonMatches(v, actual[k]));
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    return expected.length === actual.length && expected.every((e, i) => jsonMatches(e, actual[i]));
  }
  return expected === actual;
}

interface Scenario {
  id: string;
  /** "cancel_queued_task" cancels a workflow parked on a task no worker could
   * start yet and asserts what the worker observed; "worker_crash" runs a task
   * that kills its worker process and expects it retried on another. */
  kind?: string;
  workflow?: string;
  input?: unknown;
  expect?: {
    status?: string;
    result?: unknown;
    /** What the worker observed in-process, for `kind: "cancel_queued_task"`,
     * whose workflow ends cancelled and so returns no result. */
    observed?: unknown;
  };
}

/** This SDK's name to orcher-verify, whose `--sdk` picks the known gaps that apply. */
const THIS_SDK = 'typescript';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until the catalog reports the keyed workflow parked, or gives up. The
 * worker runs in this process, so "parked" is observed directly rather than
 * inferred from a status the engine reports as RUNNING either way. */
async function waitUntilParked(key: string, deadlineMs: number): Promise<boolean> {
  const until = Date.now() + deadlineMs;
  while (Date.now() < until) {
    if (parkedWorkflows.has(key)) return true;
    await sleep(50);
  }
  return false;
}

/** Runs one queued-task cancellation scenario.
 *
 * The workflow starts on a queue of its own, served by a worker that runs
 * workflows and no tasks, so the task it schedules and parks on waits for a
 * worker. Once it has parked it is cancelled, and only then is a worker that
 * runs tasks started on the queue: a queued task the cancellation failed to
 * end would start there. The workflow's cleanup runs on it too. The run must
 * end cancelled, and what the worker observed must match `expect.observed`. */
async function runCancelQueuedTaskScenario(
  client: Client,
  serverUrl: string,
  namespace: string,
  timeoutMs: number,
  sc: Scenario
): Promise<[boolean, string]> {
  if (!sc.workflow || !sc.expect)
    return [false, 'cancel_queued_task scenario missing `workflow`/`expect`'];

  const key = `conf-${randomUUID()}`;
  const taskQueue = `contract-queued-${randomUUID()}`;
  const input = { ...(isObject(sc.input) ? sc.input : {}), key };
  // With no task registered a worker does not poll for tasks, so a task
  // scheduled on its queue waits.
  const startWorker = async (runTasks: boolean): Promise<Worker> => {
    const worker = new Worker({
      serverUrl,
      namespace,
      taskQueue,
      workflows: [cancelQueuedTask],
      tasks: runTasks ? [cancelQueued, cancelQueuedCleanup] : [],
    });
    await worker.run();
    return worker;
  };

  const workers = [await startWorker(false)];
  try {
    const handle = await client.startWorkflow({
      workflowType: sc.workflow,
      taskQueue,
      args: [input],
    });
    if (!(await waitUntilParked(key, timeoutMs))) {
      await handle.cancel().catch(() => undefined);
      return [false, 'the workflow never parked'];
    }
    // Let the engine record the activation that scheduled the task, so the
    // request comes after it, as it does for a task queued for real.
    await sleep(500);
    await handle.cancel();
    workers.push(await startWorker(true));

    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const status = String(await handle.status());
      if (status === 'CANCELLED') break;
      if (status !== 'RUNNING' || Date.now() >= deadline) {
        return [false, `expected the workflow cancelled, it is ${status}`];
      }
      await sleep(200);
    }
    // A queued task the cancellation missed would be claimed by now; give its
    // handler a moment to be seen running.
    await sleep(1000);

    const observed = {
      queued_task_ran: queuedTaskRan.has(key),
      queued_task_wait: queuedTaskWait.get(key) ?? null,
      cleanup_ran: cleanupRan.has(key),
    };
    if (jsonMatches(sc.expect.observed ?? {}, observed)) return [true, ''];
    return [
      false,
      `observed mismatch\n    expected: ${JSON.stringify(sc.expect.observed)}\n    actual:   ${JSON.stringify(observed)}`,
    ];
  } finally {
    for (const worker of workers) {
      await worker.shutdown().catch(() => undefined);
    }
  }
}

/**
 * Turn "namespace does not exist" into something actionable.
 *
 * The suite needs a namespace that is not `default`, and the server will not
 * create one on demand, so the first run on a fresh engine fails here. Saying
 * how to fix it beats a NOT_FOUND from a poller.
 */
function namespaceHint(error: unknown, namespace: string): unknown {
  const text = String((error as { message?: string })?.message ?? error);
  if (!/namespace/i.test(text) || !/not exist|not found|NOT_FOUND/i.test(text)) {
    return error;
  }
  return new Error(
    `namespace '${namespace}' does not exist on this engine.\n` +
      `    Create it once:  orcher namespace create ${namespace}\n` +
      `    Or point the suite elsewhere:  ORCHER_NAMESPACE=<name> ...\n` +
      `    Original error: ${text}`
  );
}

/** Spawns a worker process of this harness that serves `taskQueue` alone.
 * When `doomed`, its `exit_if_worker_doomed` task takes the process down. */
function spawnWorker(taskQueue: string, doomed: boolean): ChildProcess {
  const env: NodeJS.ProcessEnv = { ...process.env, ORCHER_CONTRACT_WORKER_ONLY: taskQueue };
  delete env.ORCHER_CONTRACT_DOOMED_WORKER;
  if (doomed) env.ORCHER_CONTRACT_DOOMED_WORKER = '1';
  // Through ts-node, as run.sh starts this script: the process running it has
  // no loader for TypeScript in its arguments to pass on.
  const tsNode = require.resolve('ts-node/dist/bin.js');
  const args = [tsNode, '--project', join(__dirname, 'tsconfig.json'), join(__dirname, 'run.ts')];
  return spawn(process.execPath, args, {
    env,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
}

/** Resolves with the process's exit code once it has exited. */
function exited(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(child.exitCode);
  }
  return new Promise((resolve) => child.once('exit', (code) => resolve(code)));
}

/**
 * Starts the workflow on a queue of its own, served by a worker process its
 * task kills; once that process is gone, starts another, and expects the
 * workflow to complete on it.
 *
 * The task sets no timeouts, so only the engine's default heartbeat timeout,
 * given because the worker heartbeats on its own, recovers the attempt that
 * died with its worker. The wait allows for an engine at its defaults: a
 * minute's timeout and a thirty-second sweep.
 */
async function runWorkerCrashScenario(
  client: Client,
  timeoutMs: number,
  sc: Scenario
): Promise<[boolean, string]> {
  if (!sc.workflow || !sc.expect)
    return [false, 'worker_crash scenario missing `workflow`/`expect`'];
  const taskQueue = `contract-crash-${randomUUID()}`;
  const doomed = spawnWorker(taskQueue, true);
  const handle = await client.startWorkflow({
    workflowType: sc.workflow,
    workflowId: `conf-crash-${randomUUID()}`,
    taskQueue,
    args: [sc.input ?? {}],
  });
  const code = await Promise.race([exited(doomed), sleep(60_000).then(() => 'timeout' as const)]);
  if (code === 'timeout') {
    doomed.kill('SIGKILL');
    return [false, 'the task never took its worker down'];
  }
  if (code === 0) return [false, 'the first worker exited cleanly, not mid-task'];

  const survivor = spawnWorker(taskQueue, false);
  let result: unknown;
  try {
    result = await handle.resultWithTimeout(timeoutMs + 120_000);
  } catch (e) {
    return [false, `the task was never retried after its worker died: ${e}`];
  } finally {
    survivor.kill('SIGKILL');
    await exited(survivor);
  }
  if (result === null) return [false, 'the task was never retried after its worker died'];
  if (jsonMatches(sc.expect.result ?? {}, result)) return [true, ''];
  return [
    false,
    `result mismatch\n    expected: ${JSON.stringify(sc.expect.result)}\n    actual:   ${JSON.stringify(result)}`,
  ];
}

/** Runs orcher-verify's scenarios against the worker on `taskQueue`, its
 * report going to this process's output. Resolves to whether every scenario
 * passed. Awaited, not blocking: the worker runs on this event loop. */
function runVerify(
  serverUrl: string,
  namespace: string,
  taskQueue: string,
  timeoutMs: number
): Promise<boolean> {
  const verify = process.env.ORCHER_VERIFY ?? 'orcher-verify';
  const child = spawn(
    verify,
    [
      'scenarios',
      '--server-url',
      serverUrl,
      '--namespace',
      namespace,
      '--task-queue',
      taskQueue,
      '--sdk',
      THIS_SDK,
      '--result-timeout',
      String(Math.round(timeoutMs / 1000)),
    ],
    { stdio: ['ignore', 'inherit', 'inherit'] }
  );
  return new Promise((resolve) => {
    child.on('error', (e) => {
      console.log(
        `  FAIL  cannot start ${verify} (${e.message}): install it with contract/run.sh, or name it with ORCHER_VERIFY`
      );
      resolve(false);
    });
    child.on('exit', (code) => resolve(code === 0));
  });
}

async function main(): Promise<void> {
  const serverUrl = process.env.ORCHER_SERVER_URL ?? 'http://localhost:50051';
  // A real namespace, not `default`. In `default`, a child workflow created in
  // the wrong namespace would be indistinguishable from one created in its
  // parent's, so the child-workflow scenarios could not catch it.
  //
  // Create it once: `orcher namespace create contract`.
  const namespace = process.env.ORCHER_NAMESPACE ?? 'contract';
  // Set when the harness started this process to serve one queue alone, for a
  // `worker_crash` scenario whose task takes its worker process down.
  const workerOnly = process.env.ORCHER_CONTRACT_WORKER_ONLY;
  const taskQueue = workerOnly ?? 'contract';
  // How long to wait for a workflow to reach a terminal state; longer on a
  // loaded machine.
  const timeoutMs = Number(process.env.ORCHER_RESULT_TIMEOUT_SECS ?? 30) * 1000;
  // The scenarios this harness runs itself: those orcher-verify skips.
  const scenariosPath = process.env.ORCHER_SCENARIOS ?? join(__dirname, 'harness-scenarios.json');

  const spec = JSON.parse(readFileSync(scenariosPath, 'utf8')) as { scenarios: Scenario[] };
  console.log(`ORCHER contract — TypeScript worker | server ${serverUrl}`);

  // Register explicitly rather than relying on self-registration. Both paths
  // are public, and this one is what `validateOptions` steers users toward by
  // warning when the arrays are empty, so the suite drives the path users are
  // told to use. long_wait.ts covers self-registration.
  const worker = new Worker({
    serverUrl,
    namespace,
    taskQueue,
    workflows: [
      echo,
      catchTaskFailure,
      taskRetriesExhausted,
      taskNonRetryableListed,
      taskFailureType,
      taskNonRetryableMarked,
      taskUnlistedRetried,
      taskInputRoundtrip,
      contractChild,
      parentStartsChild,
      failingChild,
      parentCatchesChildFailure,
      failsFirstRun,
      parentRetriesChild,
      nonRetryableFirstRun,
      parentNonRetryableChild,
      parentTwoChildrenParallel,
      restartOnce,
      sleepOnce,
      taskTimeoutsEcho,
      typedFailure,
      reportAttempt,
      waitForEventEcho,
      waitForEventTimeout,
      outliveHeartbeatTimeout,
      heartbeatFromCode,
      crashMidTask,
      cancelSleep,
      cancelCleanupWorkflow,
      cancelSaga,
      taskTimeoutTerminal,
      sagaStepFailure,
      sagaCompensateFailure,
      countedChild,
      childIdChangesOnReplay,
      taskAddedOnReplay,
      longActivation,
      falsyTaskResults,
      falsyResult,
      listInput,
      severalArguments,
    ],
    tasks: [
      alwaysFail,
      alwaysFailRetried,
      declineCard,
      throttle,
      closeAccount,
      echoTask,
      timeoutsEchoTask,
      sleepPastHeartbeatTimeout,
      reportProgress,
      exitIfWorkerDoomed,
      cancelCleanup,
      cancelReserve,
      cancelRelease,
      exitIfWorkerDoomedOnce,
      sagaReserve,
      sagaCharge,
      sagaShip,
      sagaRelease,
      sagaRefund,
      sagaCompensationsRan,
      replayFirst,
      replayAdded,
      replayCounted,
      falsyValue,
      listTask,
      severalArgumentsTask,
    ],
  });
  try {
    await worker.run(); // starts the worker host, which registers and polls in the background
  } catch (e) {
    throw namespaceHint(e, namespace);
  }
  if (workerOnly) {
    // Serve until killed.
    await new Promise(() => undefined);
  }
  await new Promise((r) => setTimeout(r, 2000)); // let pollers warm up

  const client = new Client({ serverUrl, namespace });
  await client.connect();

  // The shared scenarios, judged by orcher-verify against this worker.
  console.log('\norcher-verify: the shared contract scenarios');
  const verified = await runVerify(serverUrl, namespace, taskQueue, timeoutMs);

  console.log(`\nThis harness: ${spec.scenarios.length} scenarios orcher-verify skips`);
  let passed = 0;
  let failed = 0;
  for (const sc of spec.scenarios) {
    const label = sc.workflow ?? '';
    let ok: boolean;
    let msg: string;
    if (sc.kind === 'cancel_queued_task') {
      [ok, msg] = await runCancelQueuedTaskScenario(client, serverUrl, namespace, timeoutMs, sc);
    } else if (sc.kind === 'worker_crash') {
      [ok, msg] = await runWorkerCrashScenario(client, timeoutMs, sc);
    } else {
      [ok, msg] = [false, `kind ${sc.kind} is orcher-verify's to judge, not this harness's`];
    }
    if (ok) {
      console.log(`  PASS  ${sc.id} (${label})${msg ? `: ${msg}` : ''}`);
      passed += 1;
    } else {
      console.log(`  FAIL  ${sc.id} (${label}): ${msg}`);
      failed += 1;
    }
  }

  await worker.shutdown().catch(() => undefined);

  // The worker measured its own calls to the engine and the work it ran, and
  // keeps those measurements once it has stopped.
  const problem = wireMetricsProblem(worker);
  if (problem) {
    console.log(`  FAIL  wire metrics: ${problem}`);
    failed += 1;
  } else {
    console.log('  PASS  wire metrics');
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (!verified) console.log('orcher-verify: some shared scenarios failed (above)');
  process.exit(failed > 0 || !verified ? 1 : 0);
}

/** What is missing from the measurements of a worker that ran the suite. */
function wireMetricsProblem(worker: Worker): string | null {
  const wire = worker.wireMetrics();
  if (!wire) return 'no measurements: the worker never started';
  const calls = (method: string): number => wire.methods[method]?.calls ?? 0;
  // An engine that hands out several items per poll is polled with the batch
  // calls; an older one, one item at a time.
  for (const one of [
    '/orcher.v1.ExecutionService/PollWorkflowExecution',
    '/orcher.v1.ExecutionService/PollTaskExecution',
  ]) {
    if (calls(one) + calls(`${one}s`) === 0) return `no calls of ${one} or ${one}s`;
  }
  for (const method of [
    '/orcher.v1.ExecutionService/CompleteWorkflowExecution',
    '/orcher.v1.ExecutionService/CompleteTaskExecution',
  ]) {
    if (calls(method) === 0) return `no calls of ${method}`;
  }
  if (!wire.work.activations || !wire.work.tasks) {
    return `no work counted: ${JSON.stringify(wire.work)}`;
  }
  return null;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
