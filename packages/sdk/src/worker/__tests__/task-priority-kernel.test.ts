/**
 * A task's priority reaches the kernel's RunTask, which core passes on to the
 * engine. A task with none goes out at 0.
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
class RefundTasks {
  @Task({ priority: 7 })
  async urgentRefund(_ctx: unknown) {
    return 0;
  }

  @Task()
  async plainRefund(_ctx: unknown) {
    return 0;
  }
}

const tasks = createTaskRefs(RefundTasks);

async function scheduledPriority(run: Parameters<typeof runner>[0]): Promise<number> {
  const commands = await runner(run)(new FakeEngine());
  const scheduled = commands.find((c) => c.what.oneofKind === 'runTask')!.what as any;
  return scheduled.runTask.priority;
}

describe('task priority on the kernel command', () => {
  it('carries the declared priority', async () => {
    expect(await scheduledPriority(async (ctx) => ctx.executeTask(tasks.urgentRefund, null))).toBe(
      7
    );
  });

  it('carries a priority passed for one call', async () => {
    expect(
      await scheduledPriority(async (ctx) =>
        ctx.executeTask(tasks.plainRefund, null, { priority: 3 })
      )
    ).toBe(3);
  });

  it('sends 0 for a task with none', async () => {
    expect(await scheduledPriority(async (ctx) => ctx.executeTask(tasks.plainRefund, null))).toBe(
      0
    );
  });
});
