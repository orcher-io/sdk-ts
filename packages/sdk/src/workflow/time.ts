/**
 * Workflow time, read from the journal.
 *
 * @packageDocumentation
 */

import { Duration, durationToMillis } from './types';

/**
 * Time helper for workflows, available as `ctx.time`.
 *
 * Workflows must make the same decisions when replayed after crashes or
 * restarts. `Date.now()` and `new Date()` return a different value on replay;
 * this clock is read from the workflow's journal instead. It starts at the
 * moment the engine journaled the workflow's start, and moves forward only
 * when the workflow receives something it waited for: a task's result, a fired
 * timer, a child's outcome or an event. It then reads as the moment the engine
 * journaled that, and never moves back.
 *
 * A closure run with `ctx.execute()` does not move it: the closure runs inside
 * the activation and its result is journaled only afterwards, so a replay
 * would read a later time after it than the run that executed it.
 *
 * Every value comes from the journal, so a replay reads the same time at each
 * point in the code as the original run, on any machine and however much
 * later, and the workflow may branch on it. Code that reads the time inside
 * one branch of a `Promise.all` may see a sibling branch's result move it,
 * depending on which branches had resolved.
 *
 * @example
 * Stamp records with the workflow's time, and escalate a slow payment:
 * ```typescript
 * // orderTasks = createTaskRefs(OrderTasks)
 * export const orderWorkflow = workflow({
 *   name: 'order-workflow',
 *   run: async (ctx: WorkflowContext, order: Order) => {
 *     const receivedAt = ctx.time.now();
 *
 *     await ctx.executeTask(orderTasks.processPayment, order);
 *     if (ctx.time.hasElapsed(Duration.fromMinutes(5))) {
 *       await ctx.executeTask(orderTasks.sendAlert, { message: 'Slow payment' });
 *     }
 *
 *     return { orderId: order.id, receivedAt: receivedAt.toISOString() };
 *   },
 * });
 * ```
 */
export class WorkflowTime {
  private readonly _startTimeMs: number;
  private _nowMs: number;

  /**
   * Creates a clock for a workflow that started at `startTimeMs`. It reads
   * `startTimeMs` until moved.
   *
   * @param startTimeMs - Workflow start time in milliseconds since the Unix epoch
   * @throws Error if `startTimeMs` is negative or not finite
   *
   * @internal
   * WorkflowContext creates this instance. Workflow code uses `ctx.time`.
   */
  constructor(startTimeMs: number) {
    if (!Number.isFinite(startTimeMs) || startTimeMs < 0) {
      throw new Error('WorkflowTime requires a valid start time in milliseconds');
    }
    this._startTimeMs = startTimeMs;
    this._nowMs = startTimeMs;
  }

  /**
   * Moves the clock forward to `atMs`. A time earlier than the clock's is
   * ignored, so results received out of journal order cannot move it back.
   *
   * @internal The workflow context calls this as the workflow receives results.
   */
  advanceTo(atMs: number): void {
    if (Number.isFinite(atMs) && atMs > this._nowMs) {
      this._nowMs = atMs;
    }
  }

  /**
   * Returns the workflow's current time.
   *
   * That is when the engine journaled the latest thing the workflow has waited
   * for and received, or its start before it has received anything. It does
   * not change while the workflow code runs between two such points, and it is
   * the same at this point in the code on every replay.
   *
   * @returns The workflow's current time
   *
   * @example
   * ```typescript
   * await ctx.executeTask(orderTasks.saveOrder, {
   *   ...order,
   *   createdAt: ctx.time.now().toISOString(),
   * });
   * ```
   */
  now(): Date {
    return new Date(this._nowMs);
  }

  /**
   * Returns when the workflow started. Unlike {@link now}, it never moves.
   *
   * @returns The workflow start time
   */
  startedAt(): Date {
    return new Date(this._startTimeMs);
  }

  /**
   * Returns the workflow's current time as an ISO 8601 string.
   *
   * @returns ISO 8601 formatted timestamp of {@link now}
   */
  toISOString(): string {
    return this.now().toISOString();
  }

  /**
   * Returns the time from the workflow's start to its current time, both read
   * from the journal.
   *
   * @returns Elapsed time since workflow start
   *
   * @example
   * ```typescript
   * await ctx.executeTask(orderTasks.processPayment, order);
   * if (ctx.time.elapsed().toMinutes() > 4) {
   *   await ctx.executeTask(orderTasks.sendWarning, { orderId: order.id });
   * }
   * ```
   */
  elapsed(): Duration {
    return Duration.fromMilliseconds(this._nowMs - this._startTimeMs);
  }

  /**
   * Returns whether at least `duration` has passed between the workflow's
   * start and its current time.
   *
   * @param duration - How long, a `Duration`
   * @returns True if the duration has elapsed
   * @throws TypeError if `duration` is not a `Duration`
   * @throws RangeError if `duration` is negative
   */
  hasElapsed(duration: Duration): boolean {
    const ms = durationToMillis(duration, 'hasElapsed');
    if (!(ms >= 0)) {
      throw new RangeError('hasElapsed requires a duration that is not negative');
    }
    return this._nowMs - this._startTimeMs >= ms;
  }

  /**
   * Returns the time left until `timeout` after the workflow's start, at its
   * current time; zero once that has passed.
   *
   * @param timeout - The timeout from the workflow's start, a `Duration`
   * @returns The time left, never negative
   * @throws TypeError if `timeout` is not a `Duration`
   * @throws RangeError if `timeout` is negative
   */
  remaining(timeout: Duration): Duration {
    const ms = durationToMillis(timeout, 'remaining');
    if (!(ms >= 0)) {
      throw new RangeError('remaining requires a timeout that is not negative');
    }
    return Duration.fromMilliseconds(Math.max(0, ms - (this._nowMs - this._startTimeMs)));
  }
}
