/**
 * A task call a workflow makes: `ctx.executeTask()` returns one, its options
 * set by chained methods before it is awaited.
 *
 * @packageDocumentation
 */

import { checkPriority } from '../di/priority';
import { Duration, durationToMillis, type TaskRetryPolicy } from './types';

/** The parts of a scheduled task's command a chained option sets. */
export interface TaskCallCommand {
  timeout?: number;
  heartbeatTimeoutMs?: number;
  queueTimeoutMs?: number;
  priority?: number;
  rateLimit?: { key: string; cost: number };
  headers?: Record<string, string>;
  retryPolicy?: TaskRetryPolicy;
}

/**
 * A call of a registered task, from `ctx.executeTask()`.
 *
 * Await it for the task's result. Before that, its methods set this call's
 * options; what they set overrides what the task declared on `@Task()` or
 * `task()`, and what they leave unset keeps it.
 *
 * @example
 * ```typescript
 * const answer = await ctx
 *   .executeTask(tasks.askModel, { prompt })
 *   .rateLimit('openai', 1200)
 *   .priority(9)
 *   .timeout(Duration.fromSeconds(60));
 * ```
 *
 * It is a `Promise`, so `Promise.all` and `Promise.race` take it like any
 * other. Its options are set in the same statement that makes the call: once
 * it is awaited, or `then` is called on it, they can no longer change.
 */
export class TaskCall<O> implements Promise<O> {
  private settled = false;
  private refused = false;
  private readonly result: Promise<O>;

  /**
   * A call answered without a new command: from the journal, or refused as
   * it was made.
   *
   * @internal
   */
  constructor(result: Promise<O>);
  /**
   * A call whose command is issued, unsent: `wait` begins its wait in the
   * microtask after the call, once the statement that made it has set its
   * options. `withdraw` takes the command back.
   *
   * @internal
   */
  constructor(
    result: undefined,
    command: TaskCallCommand,
    wait: () => Promise<O>,
    withdraw: () => void
  );
  constructor(
    result: Promise<O> | undefined,
    private readonly command?: TaskCallCommand,
    wait?: () => Promise<O>,
    private readonly withdraw?: () => void
  ) {
    this.result =
      result ??
      new Promise<O>((resolve, reject) => {
        queueMicrotask(() => {
          // A call refused for an option it was given is not waited on: its
          // command is withdrawn, and the code got the error where it set it.
          if (!this.refused) {
            wait!().then(resolve, reject);
          }
        });
      });
  }

  /**
   * Run the task under a provider rate limit: it starts only when `key` has
   * `cost` left. `cost` is what the task is expected to use, such as tokens.
   */
  rateLimit(key: string, cost: number): this {
    return this.set((command) => {
      if (typeof key !== 'string' || key.trim() === '') {
        throw new TypeError('rateLimit key must name the limit');
      }
      if (!Number.isSafeInteger(cost) || cost < 0) {
        throw new TypeError(`rateLimit cost must be a whole number of 0 or more, got ${cost}`);
      }
      command.rateLimit = { key, cost };
    });
  }

  /**
   * Send a header with the task: `value` JSON-encoded under `name`. The task
   * reads it, and the engine records it with the step. Setting the same name
   * again replaces the value. A value that is not JSON throws here.
   *
   * @example
   * ```typescript
   * await ctx
   *   .executeTask(tasks.askModel, { prompt })
   *   .header('orcher.llm', { kind: 'llm', provider: 'openai', model: 'gpt-4o' });
   * ```
   */
  header(name: string, value: unknown): this {
    return this.set((command) => {
      if (typeof name !== 'string' || name.trim() === '') {
        throw new TypeError('A header needs a name');
      }
      let encoded: string | undefined;
      try {
        encoded = JSON.stringify(value);
      } catch (error) {
        throw new TypeError(`Header ${JSON.stringify(name)} is not JSON: ${String(error)}`);
      }
      if (encoded === undefined) {
        throw new TypeError(`Header ${JSON.stringify(name)} is not JSON: ${String(value)}`);
      }
      command.headers = { ...command.headers, [name]: encoded };
    });
  }

  /** Set the dispatch priority; higher starts first among waiting tasks. */
  priority(priority: number): this {
    return this.set((command) => {
      command.priority = checkPriority(priority);
    });
  }

  /** Set the maximum time for one run of the task. */
  timeout(timeout: Duration): this {
    const ms = durationToMillis(timeout, 'timeout');
    return this.set((command) => {
      command.timeout = ms;
    });
  }

  /** Set the maximum time between heartbeats before the run is failed. */
  heartbeatTimeout(timeout: Duration): this {
    const ms = durationToMillis(timeout, 'heartbeatTimeout');
    return this.set((command) => {
      command.heartbeatTimeoutMs = ms;
    });
  }

  /** Set how long the task may wait in its queue before a worker starts it. */
  queueTimeout(timeout: Duration): this {
    const ms = durationToMillis(timeout, 'queueTimeout');
    return this.set((command) => {
      command.queueTimeoutMs = ms;
    });
  }

  /**
   * Set how the task is retried when an attempt fails, in place of the
   * policy the task declared. A field left out takes its default, not the
   * declared policy's: `maxAttempts` 3 (counting the first attempt; 0 retries
   * without limit), and the engine's delays.
   *
   * @example
   * ```typescript
   * await ctx
   *   .executeTask(tasks.chargeCard, order)
   *   .retryPolicy({ maxAttempts: 5, nonRetryableErrorTypes: ['CardDeclined'] });
   * ```
   */
  retryPolicy(policy: TaskRetryPolicy): this {
    return this.set((command) => {
      if (policy === null || typeof policy !== 'object') {
        throw new TypeError('retryPolicy takes a policy object');
      }
      const { maxAttempts, initialInterval, maxInterval, backoffCoefficient } = policy;
      if (maxAttempts !== undefined && (!Number.isSafeInteger(maxAttempts) || maxAttempts < 0)) {
        throw new TypeError(
          `retryPolicy maxAttempts must be a whole number of 0 or more, got ${maxAttempts}`
        );
      }
      for (const [name, value] of [
        ['initialInterval', initialInterval],
        ['maxInterval', maxInterval],
      ] as const) {
        if (value !== undefined && durationToMillis(value, `retryPolicy ${name}`) < 0) {
          throw new TypeError(`retryPolicy ${name} must not be negative`);
        }
      }
      if (
        backoffCoefficient !== undefined &&
        (!Number.isFinite(backoffCoefficient) || backoffCoefficient < 1)
      ) {
        throw new TypeError(
          `retryPolicy backoffCoefficient must be 1 or more, got ${backoffCoefficient}`
        );
      }
      command.retryPolicy = { ...policy };
    });
  }

  private set(change: (command: TaskCallCommand) => void): this {
    if (this.settled) {
      throw new Error("A task call's options are set before it is awaited");
    }
    // A call answered from the journal sends no command: its options were
    // sent when it first ran.
    if (this.command && !this.refused) {
      try {
        change(this.command);
      } catch (error) {
        // An option that cannot be sent throws where it is set, like a bad
        // argument, and the task is not scheduled without it.
        this.refused = true;
        this.withdraw?.();
        throw error;
      }
    }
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
    return 'TaskCall';
  }
}
