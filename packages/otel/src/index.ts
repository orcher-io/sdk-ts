/**
 * OpenTelemetry metrics and tracing for Orcher workers, as in every Orcher
 * SDK: the same metric names and labels, and one trace for each workflow run
 * whose IDs come from its run ID.
 *
 * ```typescript
 * import { metricsInterceptor, tracingInterceptor } from '@orcher/otel';
 *
 * const worker = await Worker.builder()
 *   .taskQueue('orders')
 *   .interceptor(metricsInterceptor())
 *   .interceptor(tracingInterceptor())
 *   .build();
 * ```
 *
 * @module @orcher/otel
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  ROOT_CONTEXT,
  SpanStatusCode,
  TraceFlags,
  context,
  metrics,
  trace,
  type Attributes,
  type Context,
  type Counter,
  type Histogram,
  type Meter,
  type MeterProvider,
  type Span,
  type TracerProvider,
} from '@opentelemetry/api';
import { taskOutcome, workflowOutcome, type Interceptor } from '@orcher/sdk';

/** The name of this instrumentation. */
const scope = '@orcher/otel';

/** Sets what a worker measures apart from the engine's own metrics. */
const prefix = 'orcher.worker.';

const keys = {
  workflowId: 'orcher.workflow.id',
  runId: 'orcher.workflow.run_id',
  workflowType: 'orcher.workflow.type',
  taskName: 'orcher.task.name',
  taskId: 'orcher.task.id',
  taskAttempt: 'orcher.task.attempt',
  actorName: 'orcher.actor.name',
  actorKey: 'orcher.actor.key',
  actorOperation: 'orcher.actor.operation',
  outcome: 'orcher.outcome',
} as const;

/** How an execution ended. */
type Outcome = 'completed' | 'failed' | 'cancelled' | 'restarted_fresh';

/** The ids of the trace of a run and of its workflow's span, as hex. Workers
 * of every SDK and version agree on them: the first 16 and the next 8 bytes
 * of the SHA-256 of the run ID. */
export function runTraceIds(runId: string): { traceId: string; spanId: string } {
  const hash = createHash('sha256').update(runId).digest();
  return {
    traceId: hash.subarray(0, 16).toString('hex'),
    spanId: hash.subarray(16, 24).toString('hex'),
  };
}

// ---------------------------------------------------------------------------
// Metrics

/** How {@link metricsInterceptor} measures. */
export interface MetricsOptions {
  /** Takes the measurements. The default is the program's own, from
   * `metrics.getMeterProvider()`. */
  meterProvider?: MeterProvider;
}

const longDurations = [
  0.1,
  0.5,
  1,
  5,
  10,
  30,
  60,
  300,
  900,
  3600,
  4 * 3600,
  24 * 3600,
  7 * 24 * 3600,
  30 * 24 * 3600,
];
const shortDurations = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300, 1800, 3600,
];

/** Measures one kind of execution. */
class Instruments {
  private readonly started: Counter;
  private readonly completed: Counter;
  private readonly failed: Counter;
  private readonly duration: Histogram;

  constructor(meter: Meter, name: string, what: string, bounds: number[]) {
    this.started = meter.createCounter(`${prefix}${name}.started`, {
      description: `Started ${what}`,
    });
    this.completed = meter.createCounter(`${prefix}${name}.completed`, {
      description: `Completed ${what}`,
    });
    this.failed = meter.createCounter(`${prefix}${name}.failed`, { description: `Failed ${what}` });
    this.duration = meter.createHistogram(`${prefix}${name}.duration`, {
      description: `How long ${what} took`,
      unit: 's',
      advice: { explicitBucketBoundaries: bounds },
    });
  }

  start(which: Attributes): void {
    this.started.add(1, which);
  }

  end(which: Attributes, seconds: number, outcome: Outcome): void {
    if (outcome === 'completed') {
      this.completed.add(1, which);
    } else if (outcome === 'failed') {
      this.failed.add(1, which);
    }
    this.duration.record(Math.max(seconds, 0), { ...which, [keys.outcome]: outcome });
  }
}

/**
 * Counts and times what a worker runs:
 *
 * ```text
 * orcher.worker.workflow.started, .completed, .failed         by workflow type
 * orcher.worker.workflow.duration                             and outcome
 * orcher.worker.task.started, .completed, .failed, .retry     by task name
 * orcher.worker.task.duration                                 and outcome
 * orcher.worker.actor.operation.started, .completed, .failed  by actor and operation
 * orcher.worker.actor.operation.duration                      and outcome
 * ```
 *
 * Durations are in seconds. A workflow is counted and timed once per run,
 * waits included, however often its code is replayed. A task counts per
 * attempt, and retry counts those after the first. The outcome is completed,
 * failed, cancelled or restarted_fresh; the last two are counted as neither
 * completed nor failed. No metric carries a workflow ID.
 */
export function metricsInterceptor(options: MetricsOptions = {}): Interceptor {
  const meter = (options.meterProvider ?? metrics.getMeterProvider()).getMeter(scope);
  const workflows = new Instruments(meter, 'workflow', 'workflow runs', longDurations);
  const tasks = new Instruments(meter, 'task', 'task attempts', shortDurations);
  const operations = new Instruments(meter, 'actor.operation', 'actor operations', shortDurations);
  const retries = meter.createCounter(`${prefix}task.retry`, {
    description: 'Task attempts after the first',
  });

  return {
    name: 'metrics',

    async workflow(ctx, args, next) {
      const which = { [keys.workflowType]: ctx.workflowType() };
      // The engine's clock, which says when the run started on every replay.
      const started = ctx.time.now().getTime();
      if (!ctx.isReplaying()) {
        workflows.start(which);
      }
      const ended = (outcome: Outcome | undefined) => {
        if (outcome !== undefined && !ctx.isReplaying()) {
          workflows.end(which, (Date.now() - started) / 1000, outcome);
        }
      };
      try {
        const result = await next(ctx, args);
        ended(workflowOutcome(ctx));
        return result;
      } catch (error) {
        ended(workflowOutcome(ctx, error));
        throw error;
      }
    },

    async task(ctx, args, next) {
      const which = { [keys.taskName]: ctx.taskType() };
      tasks.start(which);
      if (ctx.isRetry()) {
        retries.add(1, which);
      }
      const started = performance.now();
      try {
        const result = await next(ctx, args);
        tasks.end(which, (performance.now() - started) / 1000, 'completed');
        return result;
      } catch (error) {
        tasks.end(which, (performance.now() - started) / 1000, taskOutcome(ctx, error));
        throw error;
      }
    },

    async operation(ctx, input, next) {
      const which = { [keys.actorName]: ctx.actorName, [keys.actorOperation]: ctx.operationName };
      operations.start(which);
      const started = performance.now();
      try {
        const result = await next(ctx, input);
        operations.end(which, (performance.now() - started) / 1000, 'completed');
        return result;
      } catch (error) {
        operations.end(which, (performance.now() - started) / 1000, 'failed');
        throw error;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Tracing

/** How {@link tracingInterceptor} traces. */
export interface TracingOptions {
  /** Makes the spans. The default is the program's own, from
   * `trace.getTracerProvider()`. */
  tracerProvider?: TracerProvider;
  /**
   * The part of the runs to trace, from 0 to 1. Every worker decides the same
   * for a run, so it is traced completely or not at all. The default, 0,
   * traces every run. Use it instead of a sampler on the provider, which
   * would decide only about the workflow's span and leave those of its tasks.
   */
  sampleRatio?: number;
}

/** The ids the next span is to have, set only while the run's span starts. */
let nextIds: { traceId: string; spanId: string } | undefined;
let generatorMade = false;

/**
 * An `IdGenerator` for the tracer provider, which gives a workflow run's span
 * the ID its tasks' spans name as their parent, as in every Orcher SDK. All
 * other IDs are random.
 *
 * ```typescript
 * const provider = new TracerProvider({
 *   idGenerator: new RunIdGenerator(),
 *   spanProcessors: [new BatchSpanProcessor({ exporter })],
 * });
 * ```
 */
export class RunIdGenerator {
  constructor() {
    generatorMade = true;
  }

  generateTraceId(): string {
    return nextIds?.traceId ?? randomHex(16);
  }

  generateSpanId(): string {
    return nextIds?.spanId ?? randomHex(8);
  }
}

function randomHex(bytes: number): string {
  let id = '';
  while (id === '' || /^0+$/.test(id)) {
    id = randomBytes(bytes).toString('hex');
  }
  return id;
}

/** Whether to trace what has this trace, decided as the trace ID ratio
 * sampler does it. */
function samples(ratio: number | undefined, traceId: string): boolean {
  if (ratio === undefined || ratio <= 0 || ratio >= 1) {
    return true;
  }
  const low = BigInt(`0x${traceId.slice(16)}`) >> 1n;
  return low < BigInt(Math.floor(ratio * 2 ** 63));
}

/** A context whose parent is the run's span, remote. */
function runParent(runId: string, sampled: boolean): Context {
  const { traceId, spanId } = runTraceIds(runId);
  return trace.setSpanContext(ROOT_CONTEXT, {
    traceId,
    spanId,
    traceFlags: sampled ? TraceFlags.SAMPLED : TraceFlags.NONE,
    isRemote: true,
  });
}

function finish(span: Span, outcome: Outcome, error: unknown): void {
  span.setAttribute(keys.outcome, outcome);
  if (outcome === 'completed') {
    span.setStatus({ code: SpanStatusCode.OK });
  } else if (outcome === 'failed') {
    if (error instanceof Error) {
      try {
        span.recordException(error);
      } catch {
        // The span goes without the exception rather than the error being
        // replaced by one thrown here.
      }
    }
    span.setStatus({ code: SpanStatusCode.ERROR, message: describe(error) });
  }
}

/**
 * The text of what was thrown. Reading it can itself throw, as `String` does
 * for an object without a prototype, and that must not take the place of the
 * workflow's own error.
 */
function describe(error: unknown): string {
  try {
    return error instanceof Error ? String(error.message) : String(error);
  } catch {
    return 'the error could not be turned into text';
  }
}

/**
 * Opens a span for each workflow run, each attempt of a task and each
 * operation on an actor.
 *
 * The spans of a run are in one trace, whichever workers did the work and in
 * whatever language, because its ID is made from the run's. For the
 * workflow's span to be the parent of its tasks', the provider also needs a
 * {@link RunIdGenerator}.
 *
 * A workflow's span is sent when the run ends, once however often its code
 * is replayed, from when the run started. A task's attempt runs in its span,
 * so the spans of its own HTTP or database calls go under it. An operation's
 * trace is its own. A failure's message is on its span; inputs and results
 * are not.
 */
export function tracingInterceptor(options: TracingOptions = {}): Interceptor {
  const tracer = (options.tracerProvider ?? trace.getTracerProvider()).getTracer(scope);
  const ratio = options.sampleRatio;

  return {
    name: 'tracing',

    async workflow(ctx, args, next) {
      const started = ctx.time.now();
      let outcome: Outcome | undefined;
      let failure: unknown;
      try {
        const result = await next(ctx, args);
        outcome = workflowOutcome(ctx);
        return result;
      } catch (error) {
        outcome = workflowOutcome(ctx, error);
        failure = error;
        throw error;
      } finally {
        const runId = ctx.runId();
        const ids = runTraceIds(runId);
        if (outcome !== undefined && !ctx.isReplaying() && samples(ratio, ids.traceId)) {
          const attributes = {
            [keys.workflowId]: ctx.workflowId(),
            [keys.runId]: runId,
            [keys.workflowType]: ctx.workflowType(),
          };
          const name = `workflow.${ctx.workflowType()}`;
          let span: Span;
          if (generatorMade) {
            nextIds = ids;
            try {
              span = tracer.startSpan(name, { startTime: started, attributes }, ROOT_CONTEXT);
            } finally {
              nextIds = undefined;
            }
          } else {
            span = tracer.startSpan(
              name,
              { startTime: started, attributes },
              runParent(runId, true)
            );
          }
          finish(span, outcome, failure);
          span.end(new Date(Math.max(Date.now(), started.getTime())));
        }
      }
    },

    async task(ctx, args, next) {
      const runId = ctx.runId();
      const sampled = samples(ratio, runTraceIds(runId).traceId);
      const parent = runParent(runId, sampled);
      if (!sampled) {
        // Tells the spans the task opens itself.
        return context.with(parent, () => next(ctx, args));
      }
      const span = tracer.startSpan(
        `task.${ctx.taskType()}`,
        {
          attributes: {
            [keys.taskName]: ctx.taskType(),
            [keys.taskId]: ctx.taskId(),
            [keys.taskAttempt]: ctx.attempt(),
            [keys.workflowId]: ctx.workflowId(),
            [keys.runId]: runId,
          },
        },
        parent
      );
      try {
        const result = await context.with(trace.setSpan(parent, span), () => next(ctx, args));
        finish(span, 'completed', undefined);
        return result;
      } catch (error) {
        finish(span, taskOutcome(ctx, error), error);
        throw error;
      } finally {
        span.end();
      }
    },

    async operation(ctx, input, next) {
      const { traceId } = runTraceIds(ctx.executionId);
      if (!samples(ratio, traceId)) {
        return next(ctx, input);
      }
      // The operation's own trace, with the id of its execution's, when the
      // provider has a RunIdGenerator.
      if (generatorMade) {
        nextIds = { traceId, spanId: randomHex(8) };
      }
      let span: Span;
      try {
        span = tracer.startSpan(
          `actor.${ctx.actorName}.${ctx.operationName}`,
          {
            attributes: {
              [keys.actorName]: ctx.actorName,
              [keys.actorKey]: ctx.key,
              [keys.actorOperation]: ctx.operationName,
            },
          },
          ROOT_CONTEXT
        );
      } finally {
        nextIds = undefined;
      }
      try {
        const result = await context.with(trace.setSpan(context.active(), span), () =>
          next(ctx, input)
        );
        finish(span, 'completed', undefined);
        return result;
      } catch (error) {
        finish(span, 'failed', error);
        throw error;
      } finally {
        span.end();
      }
    },
  };
}
