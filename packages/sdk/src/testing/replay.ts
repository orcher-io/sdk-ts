/**
 * Replaying real runs against the workflow code you are about to ship.
 *
 * A run that is still open when new code is deployed is replayed against that
 * code: the code runs again from the start, and every durable call it makes
 * must match the one the run's history recorded. If it does not, the worker
 * holds the run until code that replays it is deployed.
 *
 * `replayHistories` makes that check a test. Export the open runs with
 * `orcher workflow export --out histories`, or record them with
 * `ORCHER_RECORD_ACTIVATIONS=histories`, then replay them against the code in
 * your branch:
 *
 * ```typescript
 * import './workflows'; // registers the workflows
 * import { replayHistories } from '@orcher/sdk/testing';
 *
 * it('replays every open run', async () => {
 *   (await replayHistories('histories')).assertReplays();
 * });
 * ```
 *
 * The check is the worker's own: the kernel compares each call with history
 * exactly as it does before it sends anything to the engine. No task runs,
 * nothing is sent anywhere, and no engine is needed.
 *
 * @module
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

import { getNativeModule } from '../core/native';
import { RunActivation, RunActivationResult } from '../core/generated/kernel';
import { Worker } from '../worker/worker';

/**
 * The namespace replayed activations are resolved in. A run's namespace
 * changes only the namespace a child is started in, which is never compared.
 */
const NAMESPACE = 'default';

/** What replaying a run found. */
export enum ReplayOutcome {
  /** The code made the calls the history recorded. */
  Replays = 'replays',
  /**
   * The code no longer makes the calls the history recorded. A worker running
   * it would hold the run.
   */
  Diverged = 'diverged',
  /** No workflow of the run's type is registered. */
  NotRegistered = 'not_registered',
  /** The recording could not be read, or the kernel refused the code's answer. */
  Unreadable = 'unreadable',
}

/** One run's replay. */
export interface ReplayedRun {
  /** The run's workflow id, as its directory names it. */
  workflowId: string;
  /** The run's id, as its directory names it. */
  runId: string;
  /** The run's workflow type. */
  workflowType: string;
  /** What the replay found. */
  outcome: ReplayOutcome;
  /** For a run that did not replay: why, each way described. */
  problems: string[];
}

/** What replaying the runs under a directory found. */
export class ReplayReport {
  constructor(
    /** Every run replayed, in the order the directory sorts them. */
    readonly runs: ReplayedRun[] = []
  ) {}

  /** The runs that did not replay. */
  get failures(): ReplayedRun[] {
    return this.runs.filter((run) => run.outcome !== ReplayOutcome.Replays);
  }

  /** Whether every run replayed. */
  get ok(): boolean {
    return this.failures.length === 0;
  }

  /**
   * Throws, listing every run that did not replay, unless all of them did.
   * Also throws when there was no run to replay, since a check that checked
   * nothing would pass silently.
   */
  assertReplays(): void {
    if (this.runs.length === 0) {
      throw new Error('no recorded runs to replay: export some with `orcher workflow export`');
    }
    if (!this.ok) {
      throw new Error(this.toString());
    }
  }

  toString(): string {
    const failures = this.failures;
    const lines = [`${this.runs.length} runs replayed, ${failures.length} did not replay`];
    for (const run of failures) {
      lines.push(describe(run));
    }
    return lines.join('\n');
  }
}

/** Options for {@link replayHistories}. */
export interface ReplayOptions {
  /**
   * Replay each workflow type named here against the code given instead, and
   * no other type: for example a candidate implementation,
   * `{ checkout: checkoutV2 }`. The code is a `@Workflow` class or what
   * `workflow()` returns, under any name. Without it, every registered
   * workflow is used.
   */
  workflows?: Record<string, unknown>;
}

/**
 * Replays every run under `directory` against the registered workflows, and
 * reports what each run's replay found.
 *
 * `directory` is laid out as `orcher workflow export` and
 * `ORCHER_RECORD_ACTIVATIONS` write it: `<dir>/<workflow>/<run>/*.pb`. Import
 * the modules that define your workflows first, so they are registered.
 *
 * A run that does not replay is not an error: it is in the report. Throws if
 * `directory` does not exist.
 */
export async function replayHistories(
  directory: string,
  options: ReplayOptions = {}
): Promise<ReplayReport> {
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    throw new Error(`no recorded runs directory at ${directory}`);
  }
  const native = getNativeModule();
  if (
    typeof native.kernelResolve !== 'function' ||
    typeof native.kernelCheck !== 'function' ||
    typeof native.kernelCarriesWholeJournal !== 'function'
  ) {
    throw new Error('the native module has no replay support; rebuild it (npm run build)');
  }
  const kernel = {
    resolve: native.kernelResolve.bind(native),
    check: native.kernelCheck.bind(native),
    whole: native.kernelCarriesWholeJournal.bind(native),
  };

  const silent = { debug() {}, info() {}, warn() {}, error() {} };
  const given = options.workflows ? Object.entries(options.workflows) : undefined;
  // Never run, so it connects to nothing; it only answers activations.
  const worker = new Worker({
    serverUrl: 'http://127.0.0.1:1',
    namespace: NAMESPACE,
    taskQueue: 'replay',
    logger: silent,
    ...(given ? { workflows: given.map(([, code]) => code) } : {}),
  });
  const handlers = (worker as any).workflowMap as Map<string, unknown>;
  if (given) {
    // Each given workflow answers for the type it is given as, whatever name
    // it was defined under: the worker built its handlers in the order given.
    const built = (worker as any).normalizeWorkflowEntries(given.map(([, code]) => code));
    handlers.clear();
    given.forEach(([name], i) => handlers.set(name, built[i]));
  }

  const report = new ReplayReport();
  for (const runDir of runDirs(directory)) {
    const replayed = await replayRun(worker, handlers, kernel, runDir);
    if (replayed) {
      report.runs.push(replayed);
    }
  }
  return report;
}

interface Kernel {
  resolve(pollResponse: Buffer, namespace: string): Buffer;
  check(pollResponse: Buffer, result: Buffer): string[];
  whole(pollResponse: Buffer): boolean;
}

/** Every `<workflow>/<run>` directory under `root`, sorted. */
function runDirs(root: string): Array<{ workflowId: string; runId: string; path: string }> {
  const dirs = (path: string) =>
    readdirSync(path)
      .filter((name) => statSync(join(path, name)).isDirectory())
      .sort();
  const out: Array<{ workflowId: string; runId: string; path: string }> = [];
  for (const workflowId of dirs(root)) {
    for (const runId of dirs(join(root, workflowId))) {
      out.push({ workflowId, runId, path: join(root, workflowId, runId) });
    }
  }
  return out;
}

/**
 * Replays every whole activation recorded for one run; the first that does
 * not replay decides the outcome. Undefined for a run with none to replay.
 */
async function replayRun(
  worker: Worker,
  handlers: Map<string, unknown>,
  kernel: Kernel,
  run: { workflowId: string; runId: string; path: string }
): Promise<ReplayedRun | undefined> {
  const replayed: ReplayedRun = {
    workflowId: run.workflowId,
    runId: run.runId,
    workflowType: '',
    outcome: ReplayOutcome.Replays,
    problems: [],
  };
  const files = readdirSync(run.path)
    .filter((name) => name.endsWith('-activation.pb'))
    .sort();
  let anyReplayed = false;
  for (const name of files) {
    const recorded = readFileSync(join(run.path, name));
    try {
      if (!kernel.whole(recorded)) {
        continue;
      }
    } catch (error) {
      replayed.outcome = ReplayOutcome.Unreadable;
      replayed.problems = [`${name}: ${message(error)}`];
      return replayed;
    }
    anyReplayed = true;
    const [outcome, workflowType, problems] = await replayActivation(
      worker,
      handlers,
      kernel,
      recorded
    );
    replayed.workflowType = workflowType;
    if (outcome !== ReplayOutcome.Replays) {
      replayed.outcome = outcome;
      replayed.problems = problems;
      break;
    }
  }
  return anyReplayed ? replayed : undefined;
}

/** Replays one recorded activation: what it found, the run's workflow type, and the problems found. */
async function replayActivation(
  worker: Worker,
  handlers: Map<string, unknown>,
  kernel: Kernel,
  recorded: Buffer
): Promise<[ReplayOutcome, string, string[]]> {
  let activation: RunActivation;
  try {
    activation = RunActivation.fromBinary(kernel.resolve(recorded, NAMESPACE));
  } catch (error) {
    return [ReplayOutcome.Unreadable, '', [message(error)]];
  }
  const workflowType = activation.run?.workflowType ?? '';
  if (!handlers.has(workflowType)) {
    return [ReplayOutcome.NotRegistered, workflowType, []];
  }
  const answer = await worker.runActivation(activation);
  let problems: string[];
  try {
    problems = kernel.check(recorded, Buffer.from(RunActivationResult.toBinary(answer)));
  } catch (error) {
    return [
      ReplayOutcome.Unreadable,
      workflowType,
      [`the kernel refused the answer: ${message(error)}`],
    ];
  }
  if (problems.length > 0) {
    return [ReplayOutcome.Diverged, workflowType, problems];
  }
  return [ReplayOutcome.Replays, workflowType, []];
}

function describe(run: ReplayedRun): string {
  const name = `${run.workflowId}/${run.runId} (${run.workflowType})`;
  let head: string;
  switch (run.outcome) {
    case ReplayOutcome.Replays:
      return `ok    ${name}`;
    case ReplayOutcome.Diverged:
      head = `FAIL  ${name}: the code no longer replays this run's history`;
      break;
    case ReplayOutcome.NotRegistered:
      head = `FAIL  ${name}: no workflow of this type is registered, so this run could not continue`;
      break;
    default:
      head = `FAIL  ${name}`;
  }
  return [head, ...run.problems.map((problem) => `        ${problem}`)].join('\n');
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
