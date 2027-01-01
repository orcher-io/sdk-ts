/**
 * Interceptors: code that wraps everything a worker runs, for what concerns
 * all of it, such as logging, metrics, tracing or access checks. They work as
 * in every Orcher SDK.
 *
 * @module worker/interceptors
 */

import type { ActorContext } from '../actor/context';
import { isWorkflowCancellation, isWorkflowSuspension } from '../errors';
import type { TaskContext } from '../task/context';
import type { WorkflowContext } from '../workflow/context';
import type { Logger } from './types';
import { logText } from '../core/log-text';

/** Goes on to the next interceptor, or the workflow itself. */
export type WorkflowNext = (ctx: WorkflowContext, args: unknown[]) => Promise<unknown>;

/** Goes on to the next interceptor, or the task itself. */
export type TaskNext = (ctx: TaskContext, args: unknown[]) => Promise<unknown>;

/** Goes on to the next interceptor, or the actor operation itself. */
export type OperationNext = (ctx: ActorContext, input: unknown) => Promise<unknown>;

/**
 * Wraps what a worker runs. Give it to a worker with
 * `WorkerOptions.interceptors` or `WorkerBuilder.interceptor()`; the first one
 * given is outermost.
 *
 * Each function is given the context and the input, and calls `next` to go
 * on, with the same values or others in their place. It returns what `next`
 * returned, or something else in its place. A function left out wraps
 * nothing.
 *
 * ```typescript
 * const timing: Interceptor = {
 *   name: 'timing',
 *   async task(ctx, args, next) {
 *     const start = performance.now();
 *     try {
 *       return await next(ctx, args);
 *     } finally {
 *       took.record(ctx.taskType(), performance.now() - start);
 *     }
 *   },
 * };
 * ```
 */
export interface Interceptor {
  /** The interceptor's name, for messages. */
  name: string;

  /**
   * Wraps a workflow's function. The function runs again on every replay, so
   * this must be as deterministic as the workflow: use `ctx.isReplaying()` to
   * log or count something once, and `ctx.time.now()` for the time. While the
   * run waits on a step, `next` does not settle; it settles when the run's
   * code ends. See {@link workflowOutcome}.
   */
  workflow?(ctx: WorkflowContext, args: unknown[], next: WorkflowNext): Promise<unknown>;

  /** Wraps each attempt of a task. */
  task?(ctx: TaskContext, args: unknown[], next: TaskNext): Promise<unknown>;

  /** Wraps each operation on an actor. */
  operation?(ctx: ActorContext, input: unknown, next: OperationNext): Promise<unknown>;
}

/**
 * How a workflow run's code ended, from what `next` returned or threw:
 * `undefined` when it has not ended but waits, as when an activation is
 * handed back for a step to finish.
 */
export function workflowOutcome(
  ctx: WorkflowContext,
  error?: unknown
): 'completed' | 'failed' | 'cancelled' | 'restarted_fresh' | undefined {
  if (error === undefined) {
    return ctx.isRestartFreshCalled() ? 'restarted_fresh' : 'completed';
  }
  if (isWorkflowSuspension(error)) {
    return undefined;
  }
  if (ctx.isCancelRequested() && isWorkflowCancellation(error)) {
    return 'cancelled';
  }
  return 'failed';
}

/**
 * How a task attempt ended: `cancelled` when the engine asked it to stop and
 * it failed for that.
 */
export function taskOutcome(
  ctx: TaskContext,
  error?: unknown
): 'completed' | 'failed' | 'cancelled' {
  if (error === undefined) {
    return 'completed';
  }
  return ctx.isCancelled() ? 'cancelled' : 'failed';
}

/**
 * Calls `inner` within the interceptors that wrap this kind of function, the
 * first one outermost.
 */
export function within<C, I>(
  interceptors: readonly Interceptor[],
  around: (
    interceptor: Interceptor
  ) =>
    | ((ctx: C, input: I, next: (ctx: C, input: I) => Promise<unknown>) => Promise<unknown>)
    | undefined,
  inner: (ctx: C, input: I) => Promise<unknown>
): (ctx: C, input: I) => Promise<unknown> {
  let next = inner;
  for (let i = interceptors.length - 1; i >= 0; i--) {
    const interceptor = interceptors[i]!;
    const wrap = around(interceptor);
    if (wrap === undefined) {
      continue;
    }
    const inside = next;
    next = (ctx, input) => wrap.call(interceptor, ctx, input, inside);
  }
  return next;
}

/** What {@link loggingInterceptor} logs. By default no inputs and no results. */
export interface LoggingOptions {
  /**
   * Where to log. The default is the worker's own logger.
   */
  logger?: Logger;
  /**
   * Adds the input to the line of a start, as JSON. Inputs can hold personal
   * data and secrets, also those the worker encrypts for the engine.
   */
  logInput?: boolean;
  /** Adds the result to the line of an end, as JSON. */
  logOutput?: boolean;
  /** Cuts a logged input to this many characters. Default 500. */
  maxInputLength?: number;
  /** Cuts a logged result to this many characters. Default 500. */
  maxOutputLength?: number;
}

/**
 * The worker gives an interceptor that asks for it its own logger, and uses
 * the interceptor this returns for it: one interceptor given to several
 * workers logs each worker's work to that worker's logger.
 */
export const workerLogger = Symbol('orcher.workerLogger');

/**
 * Failures a logging interceptor has logged, so that the worker does not log
 * them a second time. The worker still logs every failure not in it, such as
 * a task that timed out while the interceptor was still waiting for it.
 */
export const loggedFailures = new WeakSet<object>();

/** An interceptor that can be given the worker's logger. */
export interface UsesWorkerLogger {
  [workerLogger]?(logger: Logger): Interceptor;
}

/**
 * Logs when a workflow run, an attempt of a task and an operation on an actor
 * start and end, with how long they took and why they failed:
 *
 * ```typescript
 * const worker = await Worker.builder()
 *   .taskQueue('orders')
 *   .interceptor(loggingInterceptor())
 *   .build();
 * ```
 *
 * A failure is logged as an error and the rest as info. A workflow run is
 * logged once however often its code is replayed, and its duration is from
 * when the run started, waits included. Inputs and results are not logged
 * unless asked for.
 */
export function loggingInterceptor(options: LoggingOptions = {}): Interceptor {
  return loggingTo(options, options.logger);
}

/** The logging interceptor, writing to `logger`, or the console without one. */
function loggingTo(options: LoggingOptions, logger: Logger | undefined): Interceptor {
  const maxInput =
    options.maxInputLength && options.maxInputLength > 0 ? options.maxInputLength : 500;
  const maxOutput =
    options.maxOutputLength && options.maxOutputLength > 0 ? options.maxOutputLength : 500;
  const log = (): Logger => logger ?? consoleLogger;

  const started = (what: string, about: string, input: unknown) => {
    const extra = options.logInput ? ` input=${text(input, maxInput)}` : '';
    log().info(`${what} started (${about})${extra}`);
  };
  const ended = (
    what: string,
    about: string,
    outcome: 'completed' | 'failed' | 'cancelled' | 'restarted_fresh',
    seconds: number,
    result: unknown,
    error: unknown
  ) => {
    const duration = `duration=${Math.max(seconds, 0).toFixed(3)}s`;
    switch (outcome) {
      case 'failed':
        log().error(`${what} failed (${about}) ${duration}`, error);
        return;
      case 'cancelled':
        log().info(`${what} cancelled (${about}) ${duration}`);
        return;
      case 'restarted_fresh':
        log().info(`${what} restarted fresh (${about}) ${duration}`);
        return;
      default: {
        const extra = options.logOutput ? ` output=${text(result, maxOutput)}` : '';
        log().info(`${what} completed (${about}) ${duration}${extra}`);
      }
    }
  };

  const interceptor: Interceptor & UsesWorkerLogger = {
    name: 'logging',

    async workflow(ctx, args, next) {
      const about = `type=${logText(ctx.workflowType())}, id=${logText(ctx.workflowId())}, run=${logText(ctx.runId())}, attempt=${ctx.attempt()}`;
      // The engine's clock, which says when the run started on every replay.
      const start = ctx.time.now();
      if (!ctx.isReplaying()) {
        started('workflow', about, args.length === 1 ? args[0] : args);
      }
      let result: unknown;
      try {
        result = await next(ctx, args);
      } catch (error) {
        const outcome = workflowOutcome(ctx, error);
        if (outcome !== undefined && !ctx.isReplaying()) {
          ended(
            'workflow',
            about,
            outcome,
            (Date.now() - start.getTime()) / 1000,
            undefined,
            error
          );
        }
        throw error;
      }
      if (!ctx.isReplaying()) {
        const outcome = workflowOutcome(ctx)!;
        ended('workflow', about, outcome, (Date.now() - start.getTime()) / 1000, result, undefined);
      }
      return result;
    },

    async task(ctx, args, next) {
      const about = `type=${logText(ctx.taskType())}, id=${logText(ctx.taskId())}, run=${logText(ctx.runId())}, attempt=${ctx.attempt()}`;
      const start = performance.now();
      started('task', about, args.length === 1 ? args[0] : args);
      try {
        const result = await next(ctx, args);
        ended('task', about, 'completed', (performance.now() - start) / 1000, result, undefined);
        return result;
      } catch (error) {
        const outcome = taskOutcome(ctx, error);
        ended('task', about, outcome, (performance.now() - start) / 1000, undefined, error);
        if (typeof error === 'object' && error !== null) {
          loggedFailures.add(error);
        }
        throw error;
      }
    },

    async operation(ctx, input, next) {
      const about = `actor=${logText(ctx.actorName)}, key=${logText(ctx.key)}, operation=${logText(ctx.operationName)}`;
      const start = performance.now();
      started('operation', about, input);
      try {
        const result = await next(ctx, input);
        ended(
          'operation',
          about,
          'completed',
          (performance.now() - start) / 1000,
          result,
          undefined
        );
        return result;
      } catch (error) {
        ended('operation', about, 'failed', (performance.now() - start) / 1000, undefined, error);
        throw error;
      }
    },

    [workerLogger](workers: Logger): Interceptor {
      return logger ? interceptor : loggingTo(options, workers);
    },
  };
  return interceptor;
}

const consoleLogger: Logger = {
  debug: () => undefined,
  info: (message, ...args) => console.info(message, ...args),
  warn: (message, ...args) => console.warn(message, ...args),
  error: (message, ...args) => console.error(message, ...args),
};

/** A value as JSON, cut to `limit` characters. */
function text(value: unknown, limit: number): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    return `a value that is not JSON: ${logText(error instanceof Error ? error.message : String(error))}`;
  }
  if (json === undefined) {
    return 'undefined';
  }
  // JSON escapes every control character but not U+2028 and U+2029.
  return logText(json.length <= limit ? json : `${json.slice(0, limit)}...`);
}
