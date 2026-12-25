/**
 * A child workflow call a workflow makes: `ctx.executeChildWorkflow` and
 * `ctx.startChildWorkflow` return one, its options chained before it is
 * awaited, as for a task call.
 *
 * @module workflow/child-call
 */

import { durationToMillis, type DurationInput } from './types';
import type { ParentClosePolicy, RetryPolicy } from './types';

/** What a child call's options change: its command, or its id. @internal */
export interface ChildCallStart {
  /** Gives the child another id, before it is awaited. */
  rename(workflowId: string): void;
  /** Changes the command, when one is issued (not when answered from the journal). */
  change(apply: (command: ChildCallCommand) => void): void;
}

/** The fields of a child's start command its chained options set. @internal */
export interface ChildCallCommand {
  taskQueue: string;
  timeout?: number;
  parentClosePolicy?: ParentClosePolicy;
  retryPolicy?: Partial<RetryPolicy>;
}

/**
 * A call of a child workflow. Await it for the child's result (from
 * `executeChildWorkflow`) or its handle (from `startChildWorkflow`). Before
 * that, its methods set the call's options.
 *
 * @example
 * ```typescript
 * const receipt = await ctx
 *   .executeChildWorkflow<Receipt>('charge', order)
 *   .workflowId(`charge-${order.id}`)
 *   .executionTimeout(Duration.fromHours(1));
 * ```
 *
 * The child is started where the call is made, so its place among the
 * workflow's steps does not depend on when it is awaited; the wait starts in
 * the next microtask, after the chained options are set.
 */
export class ChildWorkflowCall<O> implements Promise<O> {
  private settled = false;
  private readonly result: Promise<O>;

  /** @internal */
  constructor(
    private readonly start: ChildCallStart | undefined,
    wait: () => O | Promise<O>,
    refused?: unknown
  ) {
    this.result =
      refused !== undefined
        ? Promise.reject(refused)
        : new Promise<O>((resolve, reject) => {
            queueMicrotask(() => {
              try {
                Promise.resolve(wait()).then(resolve, reject);
              } catch (error) {
                reject(error);
              }
            });
          });
  }

  /**
   * Give the child this id. Without one, it is named after its parent and
   * where the parent starts it, the same on every replay.
   */
  workflowId(workflowId: string): this {
    if (typeof workflowId !== 'string' || workflowId.trim() === '') {
      throw new TypeError('workflowId must be a non-empty string');
    }
    this.check();
    this.start?.rename(workflowId);
    return this;
  }

  /** Run the child on this task queue (default: the parent's). */
  taskQueue(taskQueue: string): this {
    if (typeof taskQueue !== 'string' || taskQueue.trim() === '') {
      throw new TypeError('taskQueue must be a non-empty string');
    }
    return this.set((command) => {
      command.taskQueue = taskQueue;
    });
  }

  /** Limit how long the child may run, retries included. */
  executionTimeout(timeout: DurationInput): this {
    const millis = durationToMillis(timeout);
    if (!(millis > 0)) {
      throw new RangeError('executionTimeout must be positive');
    }
    return this.set((command) => {
      command.timeout = millis;
    });
  }

  /** Say what happens to the child when the parent ends first. */
  orphanPolicy(policy: ParentClosePolicy): this {
    return this.set((command) => {
      command.parentClosePolicy = policy;
    });
  }

  /**
   * Set how the child is retried when a run of it fails. Without one, a
   * failed child is not retried and its failure reaches the parent.
   */
  retryPolicy(policy: Partial<RetryPolicy>): this {
    return this.set((command) => {
      command.retryPolicy = policy;
    });
  }

  private check(): void {
    if (this.settled) {
      throw new Error("A child workflow call's options are set before it is awaited");
    }
  }

  private set(apply: (command: ChildCallCommand) => void): this {
    this.check();
    this.start?.change(apply);
    return this;
  }

  then<R1 = O, R2 = never>(
    onFulfilled?: ((value: O) => R1 | PromiseLike<R1>) | null,
    onRejected?: ((reason: any) => R2 | PromiseLike<R2>) | null
  ): Promise<R1 | R2> {
    this.settled = true;
    return this.result.then(onFulfilled, onRejected);
  }

  catch<R = never>(onRejected?: ((reason: any) => R | PromiseLike<R>) | null): Promise<O | R> {
    this.settled = true;
    return this.result.catch(onRejected);
  }

  finally(onFinally?: (() => void) | null): Promise<O> {
    this.settled = true;
    return this.result.finally(onFinally);
  }

  get [Symbol.toStringTag](): string {
    return 'ChildWorkflowCall';
  }
}
