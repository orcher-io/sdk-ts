/**
 * Interceptors wrap the workflows, task attempts and actor operations a
 * worker runs, as in every Orcher SDK. A workflow's interceptor runs again on
 * every replay, so what it does once it does when the code is not replaying:
 * a run is then logged once when it starts and once when it ends, however
 * many activations it takes and whether or not the worker holds it.
 */

import { Duration } from '../../workflow/types';
import type { WorkflowContext } from '../../workflow/context';
import { TaskExecutor } from '../task-executor';
import type { ExecutionRequest, Logger, TaskDefinition } from '../types';
import {
  loggingInterceptor,
  workerLogger,
  workflowOutcome,
  type Interceptor,
  type UsesWorkerLogger,
} from '../interceptors';
import { FakeEngine, runToCompletion, runner, taskRef, activation } from './support/fake-engine';

jest.mock('../../core/native', () => ({
  getNativeModule: jest.fn(() => ({})),
  isNativeAvailable: jest.fn(() => true),
}));

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** A logger that keeps its info and error lines. */
function lines() {
  const kept: string[] = [];
  const logger: Logger = {
    debug() {},
    info: (message) => kept.push(`info ${message}`),
    warn: (message) => kept.push(`warn ${message}`),
    error: (message) => kept.push(`error ${message}`),
  };
  return { kept, logger };
}

const order = async (ctx: WorkflowContext, input: { item: string }) => {
  await ctx.executeTask(taskRef('reserve'), input.item);
  await ctx.sleep(Duration.fromSeconds(60));
  return { done: input.item };
};

/** Counts a run's starts and ends as the built-in interceptors do. */
function counting() {
  const seen: string[] = [];
  const interceptor: Interceptor = {
    name: 'counting',
    async workflow(ctx, args, next) {
      if (!ctx.isReplaying()) seen.push('started');
      try {
        const result = await next(ctx, args);
        if (!ctx.isReplaying()) seen.push(workflowOutcome(ctx)!);
        return result;
      } catch (error) {
        const outcome = workflowOutcome(ctx, error);
        if (outcome !== undefined && !ctx.isReplaying()) seen.push(outcome);
        throw error;
      }
    },
  };
  return { seen, interceptor };
}

describe('workflow interceptors', () => {
  it.each([
    ['replayed on every activation', 0],
    ['held by the worker', 16],
  ])('see a run start once and end once when it is %s', async (_how, maxLiveRuns) => {
    const { seen, interceptor } = counting();
    const { kept, logger } = lines();
    const activate = runner(order, maxLiveRuns, {
      interceptors: [interceptor, loggingInterceptor({ logger })],
    });

    const { output } = await runToCompletion(activate, new FakeEngine({ item: 'book' }));

    expect(output).toEqual({ done: 'book' });
    expect(seen).toEqual(['started', 'completed']);
    const workflowLines = kept.filter((l) => l.includes('workflow '));
    expect(workflowLines).toHaveLength(2);
    expect(workflowLines[0]).toMatch(
      /^info workflow started \(type=under_test, id=.*, run=.*, attempt=1\)$/
    );
    expect(workflowLines[1]).toMatch(/^info workflow completed \(.*\) duration=\d+\.\d{3}s$/);
    // Inputs and results are left out unless asked for.
    expect(kept.join('\n')).not.toContain('book');
  });

  it('wrap the workflow, the first one outermost, and can change its input and result', async () => {
    const calls: string[] = [];
    const outer: Interceptor = {
      name: 'outer',
      async workflow(ctx, args, next) {
        calls.push('outer');
        const result = (await next(ctx, [{ item: 'pen' }])) as { done: string };
        return { done: `${result.done}!` };
      },
    };
    const inner: Interceptor = {
      name: 'inner',
      async workflow(ctx, args, next) {
        calls.push(`inner ${(args[0] as { item: string }).item}`);
        return next(ctx, args);
      },
    };
    const activate = runner(order, 16, { interceptors: [outer, inner] });

    const { output } = await runToCompletion(activate, new FakeEngine({ item: 'book' }));

    expect(output).toEqual({ done: 'pen!' });
    expect(calls).toEqual(['outer', 'inner pen']);
  });

  it('see a failed run as failed, and the run fails as it would without them', async () => {
    const { seen, interceptor } = counting();
    const { kept, logger } = lines();
    const fails = async () => {
      throw new Error('out of stock');
    };
    const activate = activation(fails, 0, {
      interceptors: [interceptor, loggingInterceptor({ logger })],
    });

    const result = await activate(new FakeEngine());

    const failed = result.commands.find((c) => c.what.oneofKind === 'failRun');
    expect(failed ?? result.error).toBeDefined();
    expect(seen).toEqual(['started', 'failed']);
    expect(kept.filter((l) => l.startsWith('error workflow failed'))).toHaveLength(1);
  });

  it('log inputs and results only when asked to', async () => {
    const { kept, logger } = lines();
    const activate = runner(order, 16, {
      interceptors: [loggingInterceptor({ logger, logInput: true, logOutput: true })],
    });

    await runToCompletion(activate, new FakeEngine({ item: 'book' }));

    expect(kept.find((l) => l.includes('workflow started'))).toContain('input={"item":"book"}');
    expect(kept.find((l) => l.includes('workflow completed'))).toContain('output={"done":"book"}');
  });
});

describe('task interceptors', () => {
  const request = (attempt = 1): ExecutionRequest => ({
    executionId: 'reserve_0',
    type: 'reserve',
    input: ['book'],
    metadata: { workflowId: 'wf', runId: 'run', attempt, taskQueue: 'q', namespace: 'ns' },
  });
  const task = (body: (item: string) => Promise<unknown>): TaskDefinition => {
    const f: TaskDefinition = async (_ctx: unknown, item: unknown) => body(item as string);
    Object.defineProperty(f, 'name', { value: 'reserve' });
    return f;
  };

  it('wrap each attempt and see its context', async () => {
    const seen: string[] = [];
    const interceptor: Interceptor = {
      name: 'seeing',
      async task(ctx, args, next) {
        seen.push(`${ctx.taskType()} ${ctx.runId()} ${ctx.attempt()} ${String(args[0])}`);
        return next(ctx, ['pen']);
      },
    };
    const executor = new TaskExecutor({ logger: silent, interceptors: [interceptor] });

    const result = await executor.execute(
      task(async (item) => `reserved ${item}`),
      request(2)
    );

    expect(result.success).toBe(true);
    expect(result.result).toBe('reserved pen');
    expect(seen).toEqual(['reserve run 2 book']);
  });

  it('log a failed attempt as an error, without its input', async () => {
    const { kept, logger } = lines();
    const executor = new TaskExecutor({
      logger: silent,
      interceptors: [loggingInterceptor({ logger })],
    });

    const result = await executor.execute(
      task(async () => {
        throw new Error('no stock');
      }),
      request()
    );

    expect(result.success).toBe(false);
    expect(kept).toHaveLength(2);
    expect(kept[0]).toBe('info task started (type=reserve, id=reserve_0, run=run, attempt=1)');
    expect(kept[1]).toMatch(/^error task failed \(type=reserve, .*\) duration=\d+\.\d{3}s$/);
    expect(kept.join('\n')).not.toContain('book');
  });

  it('log to each worker its own work when one interceptor is given to two', async () => {
    const shared = loggingInterceptor() as Interceptor & UsesWorkerLogger;
    const first = lines();
    const second = lines();
    const forFirst = shared[workerLogger]!(first.logger);
    const forSecond = shared[workerLogger]!(second.logger);

    await new TaskExecutor({ logger: silent, interceptors: [forFirst] }).execute(
      task(async () => 'one'),
      request()
    );
    await new TaskExecutor({ logger: silent, interceptors: [forSecond] }).execute(
      task(async () => 'two'),
      request()
    );

    expect(first.kept).toHaveLength(2);
    expect(second.kept).toHaveLength(2);
  });

  it('keep the logger it was given, whichever worker runs it', () => {
    const { logger } = lines();
    const given = loggingInterceptor({ logger }) as Interceptor & UsesWorkerLogger;
    expect(given[workerLogger]!(silent)).toBe(given);
  });
});

describe('the logging interceptor', () => {
  it('writes line breaks in an actor key as escapes, so a key cannot start a line', async () => {
    const { kept, logger } = lines();
    const interceptor = loggingInterceptor({ logger });
    const ctx = {
      actorName: 'cart',
      key: 'c-1\nerror operation failed (actor=bank)',
      operationName: 'add',
    } as any;
    await interceptor.operation!(ctx, 1, async () => 2);
    expect(kept).toHaveLength(2);
    for (const line of kept) {
      expect(line).not.toContain('\n');
      expect(line).toContain('key=c-1\\nerror operation failed (actor=bank)');
    }
  });
});
