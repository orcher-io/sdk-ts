/**
 * A task call's rate limit reaches the kernel's RunTask, which core passes on
 * to the engine. A call without one goes out with none.
 */

import 'reflect-metadata';
import { Tasks } from '../../di/decorators/tasks';
import { createTaskRefs } from '../../di/types';
import { Task } from '../../di/decorators/task';
import { FakeEngine, runner } from './support/fake-engine';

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
}

const tasks = createTaskRefs(ModelTasks);

async function scheduled(run: Parameters<typeof runner>[0]): Promise<any> {
  const commands = await runner(run)(new FakeEngine());
  return (commands.find((c) => c.what.oneofKind === 'runTask')!.what as any).runTask;
}

describe('task rate limit on the kernel command', () => {
  it('carries the rate limit passed for one call', async () => {
    const runTask = await scheduled(async (ctx) =>
      ctx.executeTask(tasks.askModel, null, { rateLimit: { key: 'openai', cost: 1200 } })
    );
    expect(runTask.rateLimit).toEqual({ key: 'openai', cost: '1200' });
  });

  it('sends none for a call without one', async () => {
    const runTask = await scheduled(async (ctx) => ctx.executeTask(tasks.askModel, null));
    expect(runTask.rateLimit).toBeUndefined();
  });

  it('refuses a limit with no key or a cost that is not a whole number', async () => {
    for (const rateLimit of [
      { key: ' ', cost: 1 },
      { key: 'openai', cost: -1 },
      { key: 'openai', cost: 1.5 },
    ]) {
      await expect(
        runner(async (ctx) => ctx.executeTask(tasks.askModel, null, { rateLimit }))(
          new FakeEngine()
        )
      ).rejects.toThrow(/rateLimit/);
    }
  });
});
