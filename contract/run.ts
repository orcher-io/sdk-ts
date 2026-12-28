/**
 * The TypeScript contract worker: serves the shared contract catalog for
 * orcher-verify (sdk-core's `verify/`), which runs and judges the shared
 * contract scenarios. The scenarios and their judgement are sdk-core's, the
 * same for every SDK; CI runs them with sdk-core's contract action.
 *
 * orcher-verify starts this worker itself, once for each queue a scenario
 * needs, and stops it with SIGTERM. What it reads is in sdk-core's
 * verify/README.md, "The worker command":
 *
 * - `ORCHER_SERVER_URL`, `ORCHER_NAMESPACE`, `ORCHER_TASK_QUEUE` and
 *   `ORCHER_API_KEY` (when set);
 * - `ORCHER_CONTRACT_DOOMED_WORKER=1`: the catalog's crash task exits the
 *   process, as a worker dying mid-task would;
 * - `ORCHER_CONTRACT_NO_TASKS=1`: serve workflows and actors, run no tasks.
 *
 * With `ORCHER_CONTRACT_WIRE_REPORT` naming a directory, a worker that runs
 * tasks and is not doomed writes there, when stopped, whether its own wire
 * measurements add up (contract/check-wire-reports.sh reads them).
 *
 * Usage (against an already-running engine on :50051):
 *   ./contract/run.sh
 */
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';

import { Worker } from '@orcher/sdk';
import type { Transport } from '@orcher/sdk';

// The catalog is imported for its named exports below. Importing it also
// self-registers its task()/workflow() handlers with the global registry,
// which the worker collects at start.
import {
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
  cancelCleanup,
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
  childWaitsForEvent,
  parentSendsEveryChildAnEvent,
  childWaitsForThreeEvents,
  parentSendsOneChildThreeEvents,
  cancelQueued,
  cancelQueuedTask,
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
  cancelQueuedCleanup,
} from './catalog';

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

async function main(): Promise<void> {
  const serverUrl = process.env.ORCHER_SERVER_URL ?? 'http://localhost:50051';
  // A real namespace, not `default`. In `default`, a child workflow created in
  // the wrong namespace would be indistinguishable from one created in its
  // parent's, so the child-workflow scenarios could not catch it.
  const namespace = process.env.ORCHER_NAMESPACE ?? 'contract';
  const taskQueue = process.env.ORCHER_TASK_QUEUE ?? 'contract';
  // With no task registered the worker does not poll for tasks, so a task
  // scheduled on its queue waits for another worker.
  const noTasks = Boolean(process.env.ORCHER_CONTRACT_NO_TASKS);
  const doomed = Boolean(process.env.ORCHER_CONTRACT_DOOMED_WORKER);
  const transport = contractTransport();

  // Register explicitly rather than relying on self-registration. Both paths
  // are public, and this one is what `validateOptions` steers users toward by
  // warning when the arrays are empty, so the suite drives the path users are
  // told to use. long_wait.ts covers self-registration.
  const worker = new Worker({
    serverUrl,
    namespace,
    taskQueue,
    ...(process.env.ORCHER_API_KEY ? { apiKey: process.env.ORCHER_API_KEY } : {}),
    transport,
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
      childWaitsForEvent,
      parentSendsEveryChildAnEvent,
      childWaitsForThreeEvents,
      parentSendsOneChildThreeEvents,
      cancelQueuedTask,
    ],
    tasks: noTasks
      ? []
      : [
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
          cancelQueued,
          cancelQueuedCleanup,
        ],
  });

  // Stopped with SIGTERM: shut down gracefully, as a deployment would.
  const stopped = new Promise<void>((resolve) => {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => resolve());
  });
  try {
    await worker.run(); // starts the worker host, which registers and polls in the background
  } catch (e) {
    throw namespaceHint(e, namespace);
  }
  await stopped;
  await worker.shutdown().catch(() => undefined);

  const reportDir = process.env.ORCHER_CONTRACT_WIRE_REPORT;
  if (reportDir && !noTasks && !doomed) {
    const problem = wireMetricsProblem(worker, transport);
    mkdirSync(reportDir, { recursive: true });
    writeFileSync(
      join(reportDir, `${taskQueue}.txt`),
      problem === null ? 'PASS\n' : `FAIL ${problem}\n`
    );
  }
  process.exit(0);
}

/** What is missing from the measurements of a worker that ran the suite. */
/** The transport ORCHER_CONTRACT_TRANSPORT names: poll (the default) or stream. */
function contractTransport(): Transport {
  const named = process.env.ORCHER_CONTRACT_TRANSPORT || 'poll';
  if (named !== 'poll' && named !== 'stream') {
    throw new Error(`ORCHER_CONTRACT_TRANSPORT must be poll or stream, not ${named}`);
  }
  return named;
}

const SESSION_OPEN = '/orcher.v1.WorkerSession/Open';

/** The calls a polling worker gets its work with. */
const POLLS = [
  '/orcher.v1.ExecutionService/PollWorkflowExecution',
  '/orcher.v1.ExecutionService/PollWorkflowExecutions',
  '/orcher.v1.ExecutionService/PollTaskExecution',
  '/orcher.v1.ExecutionService/PollTaskExecutions',
];

function wireMetricsProblem(worker: Worker, transport: Transport): string | null {
  const wire = worker.wireMetrics();
  if (!wire) return 'no measurements: the worker never started';
  const calls = (method: string): number => wire.methods[method]?.calls ?? 0;
  if (transport === 'stream') {
    // On the stream the work is pushed and the results go back on it, so the
    // session was opened and nothing was polled: a poll would mean the worker
    // fell back to polling, and the suite ran on the wrong path.
    if (calls(SESSION_OPEN) === 0) return `no calls of ${SESSION_OPEN}`;
    for (const method of POLLS) {
      if (calls(method) > 0) {
        return `${method} called ${calls(method)} times: the worker fell back to polling`;
      }
    }
    if (!wire.work.activations || !wire.work.tasks) {
      return `no work counted: ${JSON.stringify(wire.work)}`;
    }
    return null;
  }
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
