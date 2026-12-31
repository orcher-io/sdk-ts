/**
 * A task call's options, chained on it, reach the kernel's RunTask, which core
 * passes on to the engine. A call without one goes out with none. Calls keep
 * their step order whenever they are awaited.
 */

import 'reflect-metadata';
import { Tasks } from '../../di/decorators/tasks';
import { createTaskRefs } from '../../di/types';
import { Task } from '../../di/decorators/task';
import { FakeEngine, runner } from './support/fake-engine';
import { Duration } from '../../workflow/types';

// A worker connects to nothing until run(), which none of these call.
jest.mock('../../core/native', () => ({
  getNativeModule: jest.fn(() => ({})),
  isNativeAvailable: jest.fn(() => true),
}));

@Tasks()
class ModelTasks {
  @Task()
  async askModel(_ctx: unknown) {
    return '';
  }

  @Task({ priority: 3, retryPolicy: { maxAttempts: 7, initialInterval: Duration.fromSeconds(2) } })
  async summarize(_ctx: unknown) {
    return '';
  }
}

const tasks = createTaskRefs(ModelTasks);

async function scheduled(run: Parameters<typeof runner>[0]): Promise<any> {
  return (await scheduledAll(run))[0];
}

async function scheduledAll(run: Parameters<typeof runner>[0]): Promise<any[]> {
  const commands = await runner(run)(new FakeEngine());
  return commands
    .filter((c) => c.what.oneofKind === 'runTask')
    .map((c) => ({ stepId: c.stepId, ...(c.what as any).runTask }));
}

describe('task rate limit on the kernel command', () => {
  it('carries the rate limit chained on the call', async () => {
    const runTask = await scheduled(async (ctx) =>
      ctx.executeTask(tasks.askModel, null).rateLimit('openai', 1200)
    );
    expect(runTask.rateLimit).toEqual({ key: 'openai', cost: '1200' });
  });

  it("overrides the task's declared options with chained ones", async () => {
    const runTask = await scheduled(async (ctx) =>
      ctx.executeTask(tasks.summarize, null).priority(9).timeout(Duration.fromMinutes(1))
    );
    expect(runTask.priority).toBe(9);
    expect(runTask.attemptTimeout).toEqual({ seconds: '60', nanos: 0 });
  });

  it('still takes the deprecated options object', async () => {
    const runTask = await scheduled(async (ctx) =>
      ctx.executeTask(tasks.askModel, null, { rateLimit: { key: 'openai', cost: 5 } })
    );
    expect(runTask.rateLimit).toEqual({ key: 'openai', cost: '5' });
  });

  it('keeps step order and each call its own options under Promise.all', async () => {
    const runTasks = await scheduledAll(async (ctx) => {
      const first = ctx.executeTask(tasks.askModel, 'a').rateLimit('key-a', 1);
      const second = ctx.executeTask(tasks.askModel, 'b').rateLimit('key-b', 1);
      await Promise.all([second, first]);
    });
    expect(runTasks.map((t) => t.rateLimit.key)).toEqual(['key-a', 'key-b']);
  });

  it('throws a refused option where it is set, and sends no task for it', async () => {
    let refused: unknown;
    const commands = await runner(async (ctx) => {
      try {
        await ctx.executeTask(tasks.askModel, null).rateLimit('openai', 1.5);
      } catch (error) {
        refused = error;
      }
    })(new FakeEngine());
    expect(String(refused)).toMatch(/rateLimit cost/);
    expect(commands.filter((c) => c.what.oneofKind === 'runTask')).toEqual([]);
  });

  it('refuses options once the call is awaited', async () => {
    let refused: unknown;
    await runner(async (ctx) => {
      const call = ctx.executeTask(tasks.askModel, null);
      void call.then(
        () => undefined,
        () => undefined
      );
      try {
        call.priority(1);
      } catch (error) {
        refused = error;
      }
    })(new FakeEngine());
    expect(String(refused)).toMatch(/before it is awaited/);
  });

  it('sends none for a call without one', async () => {
    const runTask = await scheduled(async (ctx) => ctx.executeTask(tasks.askModel, null));
    expect(runTask.rateLimit).toBeUndefined();
  });

  it('refuses a limit with no key or a cost that is not a whole number', async () => {
    for (const [key, cost] of [
      [' ', 1],
      ['openai', -1],
      ['openai', 1.5],
    ] as const) {
      await expect(
        runner(async (ctx) => ctx.executeTask(tasks.askModel, null).rateLimit(key, cost))(
          new FakeEngine()
        )
      ).rejects.toThrow(/rateLimit/);
    }
  });

  it("replaces the task's declared retry policy with the call's own", async () => {
    const runTask = await scheduled(async (ctx) =>
      ctx
        .executeTask(tasks.summarize, null)
        .retryPolicy({ maxAttempts: 5, nonRetryableErrorTypes: ['CardDeclined'] })
    );
    expect(runTask.retryPolicy).toEqual(
      expect.objectContaining({ maxAttempts: 5, neverRetryTypes: ['CardDeclined'] })
    );
    // The declared policy's first delay is not carried over.
    expect(runTask.retryPolicy.firstDelay).toBeUndefined();
  });

  it('sends the declared retry policy for a call without its own', async () => {
    const runTask = await scheduled(async (ctx) => ctx.executeTask(tasks.summarize, null));
    expect(runTask.retryPolicy).toEqual(
      expect.objectContaining({ maxAttempts: 7, firstDelay: { seconds: '2', nanos: 0 } })
    );
  });

  it('refuses a retry policy it cannot send', async () => {
    for (const policy of [
      { maxAttempts: -1 },
      { maxAttempts: 1.5 },
      { initialInterval: Duration.fromMilliseconds(-1) },
      { initialInterval: 1_000 as unknown as Duration },
      { backoffCoefficient: 0.5 },
    ]) {
      await expect(
        runner(async (ctx) => ctx.executeTask(tasks.askModel, null).retryPolicy(policy))(
          new FakeEngine()
        )
      ).rejects.toThrow(/retryPolicy/);
    }
  });
});
