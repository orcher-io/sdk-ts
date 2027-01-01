/**
 * The OpenTelemetry interceptors measure and trace as in every Orcher SDK: a
 * workflow run is counted, timed and traced once however many activations it
 * takes, with the same names, labels and trace IDs.
 */

import { createHash } from 'node:crypto';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { context, SpanStatusCode } from '@opentelemetry/api';
import { MeterProvider, MetricReader, type DataPoint } from '@opentelemetry/sdk-metrics';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { Duration, type WorkflowContext } from '@orcher/sdk';
import { TaskExecutor } from '../../../sdk/src/worker/task-executor';
import type { ExecutionRequest, Logger, TaskDefinition } from '../../../sdk/src/worker/types';
import {
  FakeEngine,
  activation,
  runToCompletion,
  runner,
  taskRef,
} from '../../../sdk/src/worker/__tests__/support/fake-engine';
import { RunIdGenerator, metricsInterceptor, runTraceIds, tracingInterceptor } from '../index';

jest.mock('../../../sdk/src/core/native', () => ({
  getNativeModule: jest.fn(() => ({})),
  isNativeAvailable: jest.fn(() => true),
}));

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

class TestReader extends MetricReader {
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}

const order = async (ctx: WorkflowContext, input: { item: string }) => {
  await ctx.executeTask(taskRef('reserve'), input.item);
  await ctx.sleep(Duration.fromSeconds(60));
  return { done: input.item };
};

/** The points of each metric, by name. */
async function collected(reader: TestReader) {
  const { resourceMetrics } = await reader.collect();
  const points = new Map<string, DataPoint<unknown>[]>();
  for (const scope of resourceMetrics.scopeMetrics) {
    for (const metric of scope.metrics) {
      points.set(metric.descriptor.name, metric.dataPoints as DataPoint<unknown>[]);
    }
  }
  return points;
}

const taskRequest = (runId: string, attempt = 1): ExecutionRequest => ({
  executionId: 'reserve_0',
  type: 'reserve',
  input: ['book'],
  metadata: { workflowId: 'wf', runId, attempt, taskQueue: 'q', namespace: 'ns' },
});

const reserve = (body: () => Promise<unknown>): TaskDefinition => {
  const f: TaskDefinition = async () => body();
  Object.defineProperty(f, 'name', { value: 'reserve' });
  return f;
};

describe('metricsInterceptor', () => {
  it.each([
    ['replayed on every activation', 0],
    ['held by the worker', 16],
  ])('counts and times a run once when it is %s', async (_how, maxLiveRuns) => {
    const reader = new TestReader();
    const meterProvider = new MeterProvider({ readers: [reader] });
    const activate = runner(order, maxLiveRuns, {
      interceptors: [metricsInterceptor({ meterProvider })],
    });

    await runToCompletion(activate, new FakeEngine({ item: 'book' }));

    const points = await collected(reader);
    const started = points.get('orcher.worker.workflow.started')!;
    expect(started).toHaveLength(1);
    expect(started[0]!.value).toBe(1);
    expect(started[0]!.attributes).toEqual({ 'orcher.workflow.type': 'under_test' });
    expect(points.get('orcher.worker.workflow.completed')![0]!.value).toBe(1);
    expect(points.get('orcher.worker.workflow.failed')).toBeUndefined();
    const duration = points.get('orcher.worker.workflow.duration')!;
    expect(duration).toHaveLength(1);
    expect(duration[0]!.attributes).toEqual({
      'orcher.workflow.type': 'under_test',
      'orcher.outcome': 'completed',
    });
    expect((duration[0]!.value as { count: number }).count).toBe(1);
  });

  it('counts a failed run as failed', async () => {
    const reader = new TestReader();
    const meterProvider = new MeterProvider({ readers: [reader] });
    const activate = activation(
      async () => {
        throw new Error('out of stock');
      },
      0,
      { interceptors: [metricsInterceptor({ meterProvider })] }
    );

    await activate(new FakeEngine());

    const points = await collected(reader);
    expect(points.get('orcher.worker.workflow.failed')![0]!.value).toBe(1);
    expect(points.get('orcher.worker.workflow.completed')).toBeUndefined();
  });

  it('counts task attempts and retries by task name, in seconds', async () => {
    const reader = new TestReader();
    const meterProvider = new MeterProvider({ readers: [reader] });
    const executor = new TaskExecutor({
      logger: silent,
      interceptors: [metricsInterceptor({ meterProvider })],
    });

    await executor.execute(
      reserve(async () => 'ok'),
      taskRequest('run-1', 1)
    );
    await executor.execute(
      reserve(async () => {
        throw new Error('no stock');
      }),
      taskRequest('run-1', 2)
    );

    const points = await collected(reader);
    const which = { 'orcher.task.name': 'reserve' };
    expect(points.get('orcher.worker.task.started')![0]).toMatchObject({
      value: 2,
      attributes: which,
    });
    expect(points.get('orcher.worker.task.completed')![0]!.value).toBe(1);
    expect(points.get('orcher.worker.task.failed')![0]!.value).toBe(1);
    expect(points.get('orcher.worker.task.retry')![0]!.value).toBe(1);
    const outcomes = points
      .get('orcher.worker.task.duration')!
      .map((p) => p.attributes['orcher.outcome'])
      .sort();
    expect(outcomes).toEqual(['completed', 'failed']);
  });
});

describe('tracingInterceptor', () => {
  beforeAll(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  });
  afterAll(() => {
    context.disable();
  });

  it('makes the IDs every SDK makes from a run ID', () => {
    const hash = createHash('sha256').update('run-1').digest('hex');
    expect(runTraceIds('run-1')).toEqual({
      traceId: hash.slice(0, 32),
      spanId: hash.slice(32, 48),
    });
    // As Go, Python and Rust have it.
    expect(runTraceIds('run-1')).toEqual({
      traceId: '4e65d3fbe8ad6535681b021b30785b12',
      spanId: 'b6c0e3f8878859a4',
    });
  });

  it('sends one span per run, the parent of its tasks, in the run trace', async () => {
    const exporter = new InMemorySpanExporter();
    const tracerProvider = new TracerProvider({
      idGenerator: new RunIdGenerator(),
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    const engine = new FakeEngine({ item: 'book' });
    const activate = runner(order, 0, {
      interceptors: [tracingInterceptor({ tracerProvider })],
    });
    await runToCompletion(activate, engine);
    const runs = exporter.getFinishedSpans();
    expect(runs).toHaveLength(1);
    const run = runs[0]!;
    const runId = run.attributes['orcher.workflow.run_id'] as string;
    const ids = runTraceIds(runId);

    // A task of that run, with a span of its own code under its attempt's.
    const executor = new TaskExecutor({
      logger: silent,
      interceptors: [tracingInterceptor({ tracerProvider })],
    });
    await executor.execute(
      reserve(async () => {
        tracerProvider.getTracer('app').startSpan('http.get').end();
        return 'ok';
      }),
      taskRequest(runId)
    );

    const spans = exporter.getFinishedSpans();
    const byName = new Map(spans.map((s) => [s.name, s]));
    expect(run.name).toBe('workflow.under_test');
    expect(run.spanContext().traceId).toBe(ids.traceId);
    expect(run.spanContext().spanId).toBe(ids.spanId);
    expect(run.parentSpanContext).toBeUndefined();
    expect(run.attributes['orcher.outcome']).toBe('completed');
    expect(run.status.code).toBe(SpanStatusCode.OK);

    const task = byName.get('task.reserve')!;
    expect(task.spanContext().traceId).toBe(ids.traceId);
    expect(task.parentSpanContext?.spanId).toBe(ids.spanId);
    expect(task.attributes['orcher.task.attempt']).toBe(1);
    const own = byName.get('http.get')!;
    expect(own.spanContext().traceId).toBe(ids.traceId);
    expect(own.parentSpanContext?.spanId).toBe(task.spanContext().spanId);
  });

  it('gives a failed run an error status, and traces no run sampled out', async () => {
    const exporter = new InMemorySpanExporter();
    const tracerProvider = new TracerProvider({
      idGenerator: new RunIdGenerator(),
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    const fails = activation(
      async () => {
        throw new Error('out of stock');
      },
      0,
      { interceptors: [tracingInterceptor({ tracerProvider })] }
    );
    await fails(new FakeEngine());
    const [run] = exporter.getFinishedSpans();
    expect(run!.attributes['orcher.outcome']).toBe('failed');
    expect(run!.status).toEqual({ code: SpanStatusCode.ERROR, message: 'out of stock' });

    exporter.reset();
    const tiny = activation(async () => 1, 0, {
      interceptors: [tracingInterceptor({ tracerProvider, sampleRatio: 1e-12 })],
    });
    await tiny(new FakeEngine());
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });

  it('leaves the workflow its own error when what was thrown has no text', async () => {
    const exporter = new InMemorySpanExporter();
    const tracerProvider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    // String() throws a TypeError for an object without a prototype.
    const throwsBare = async () => {
      throw Object.create(null);
    };
    const without = await activation(throwsBare, 0)(new FakeEngine());
    const traced = await activation(throwsBare, 0, {
      interceptors: [tracingInterceptor({ tracerProvider })],
    })(new FakeEngine());
    expect(traced.successful).toBe(false);
    expect(traced.error).toBe(without.error);
    const [run] = exporter.getFinishedSpans();
    expect(run!.attributes['orcher.outcome']).toBe('failed');
    expect(run!.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'the error could not be turned into text',
    });
  });
});
