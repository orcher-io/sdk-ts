/**
 * Live runs: a workflow's code kept suspended between activations.
 *
 * Without live runs, a step that has to wait hands the code a promise that
 * never settles, and the run's next activation runs the code again from the
 * start, reading back every outcome it already had: the cost of an
 * activation grows with the run's history.
 *
 * With live runs, the worker holds the code of up to `maxLiveRuns` runs
 * where it waits. The run's next activation is a continuation carrying only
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

import type { WorkflowContext } from '../workflow/context';
import type { HeldCode } from './workflow-executor';

/** The environment variable that sets `maxLiveRuns` when the worker is given none. */
export const MAX_LIVE_RUNS_ENV = 'ORCHER_MAX_LIVE_RUNS';

/** `maxLiveRuns`, or the environment's, or 0. */
export function resolveMaxLiveRuns(explicit?: number): number {
  const value = explicit ?? Number(process.env[MAX_LIVE_RUNS_ENV] ?? 0);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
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
 * The runs this worker holds, at most `maxRuns`, the least recently
 * activated dropped first. A dropped run's code is left where it waits: its
 * promises never settle, and it is collected.
 */
export class LiveRuns {
  private readonly runs = new Map<string, HeldRun>();

  constructor(
    readonly maxRuns: number,
    /** Tells sdk-core a run is no longer held, so it is next sent whole. */
    private readonly release: (runId: string) => void
  ) {}

  get size(): number {
    return this.runs.size;
  }

  /** The held run, no longer held: it is held again with `keep`. */
  take(runId: string): HeldRun | undefined {
    const run = this.runs.get(runId);
    this.runs.delete(runId);
    return run;
  }

  /** Hold `run`, dropping the least recently activated run over the limit. */
  keep(run: HeldRun): void {
    this.runs.delete(run.runId);
    this.runs.set(run.runId, run);
    while (this.runs.size > this.maxRuns) {
      const oldest = this.runs.keys().next().value as string;
      this.runs.delete(oldest);
      this.release(oldest);
    }
  }

  /** Drop every run, as the worker stops. */
  clear(): void {
    this.runs.clear();
  }
}
