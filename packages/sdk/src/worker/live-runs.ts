/**
 * Live runs: a workflow's code kept suspended between activations.
 *
 * Without live runs, a step that has to wait hands the code a promise that
 * never settles, and the run's next activation runs the code again from the
 * start, reading back every outcome it already had: the cost of an
 * activation grows with the run's history.
 *
 * With live runs, the worker holds the code of up to `maxLiveRuns` runs
 * where it waits, the runs sdk-core tells it to hold. The run's next activation is a continuation carrying only
 * the new outcomes: they are loaded into the run's context, every wait looks
 * again (`WorkflowContext.continueActivation`), and the code goes on from
 * where it stopped. The engine and sdk-core see what they would of a full
 * replay: sdk-core puts the calls of earlier activations ahead of each answer
 * (sdk-core's `docs/workflow-cache.md`). A run that is not held is sent
 * whole, and runs from the start as before.
 *
 * @module @orcher/sdk/worker/live-runs
 * @internal
 */

import { variable } from '../environment';
import type { WorkflowContext } from '../workflow/context';
import type { HeldCode } from './workflow-executor';

/** The environment variable that sets `maxLiveRuns` when the worker is given none. */
export const MAX_LIVE_RUNS_ENV = 'ORCHER_MAX_LIVE_RUNS';

/**
 * `maxLiveRuns`, or the environment's, or 0.
 *
 * @throws {Error} If no number is given and `ORCHER_MAX_LIVE_RUNS` is not a
 *   whole number of at least 0.
 */
export function resolveMaxLiveRuns(explicit?: number): number {
  if (explicit !== undefined) {
    return Number.isSafeInteger(explicit) && explicit > 0 ? explicit : 0;
  }
  const value = variable(MAX_LIVE_RUNS_ENV);
  if (value === undefined) {
    return 0;
  }
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(
      `${MAX_LIVE_RUNS_ENV} must be a whole number of at least 0, not ${JSON.stringify(value)}`
    );
  }
  return Number(value);
}

/** A run whose code the worker holds, suspended where it last waited. */
export interface HeldRun {
  runId: string;
  context: WorkflowContext;
  /** The code, started by the run's first activation here. */
  code: HeldCode;
  /** The `sequence` of the last outcome the code has been given. */
  lastSequence: number;
}

/**
 * The runs this worker holds between activations.
 *
 * sdk-core decides which runs are held (`kernel_holds_live_runs`): an
 * activation says whether to hold its run once it waits (`hold`), and names
 * the runs to release (`releaseRuns`), whose places sdk-core gave to other
 * runs. The worker drops no run on its own, so a cap below the number of
 * active runs keeps the runs it holds rather than trading them away. A
 * dropped run's code is left where it waits: its promises never settle, and
 * it is collected.
 */
export class LiveRuns {
  private readonly runs = new Map<string, HeldRun>();

  constructor(readonly maxRuns: number) {}

  get size(): number {
    return this.runs.size;
  }

  /** The held run, no longer held: it is held again with `keep`. */
  take(runId: string): HeldRun | undefined {
    const run = this.runs.get(runId);
    this.runs.delete(runId);
    return run;
  }

  /** Hold `run`. */
  keep(run: HeldRun): void {
    this.runs.set(run.runId, run);
  }

  /** Drop the runs sdk-core released: their next activations come whole. */
  release(runIds: readonly string[]): void {
    for (const runId of runIds) {
      this.runs.delete(runId);
    }
  }

  /** Drop every run, as the worker stops. */
  clear(): void {
    this.runs.clear();
  }
}
