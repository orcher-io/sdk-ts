/**
 * A task's dispatch priority reaches the schedule command and the kernel.
 *
 * `task({ priority })` and `@Task({ priority })` declare it for every call,
 * `ctx.executeTask(ref, input, { priority })` sets it for one, and a task with
 * neither goes out at 0. Higher starts first among a queue's waiting tasks.
 */

import 'reflect-metadata';
import { task } from '../task';
import { Task, Tasks } from '../../di/decorators';
import { createTaskRefs } from '../../di';
import { WorkflowContext, WorkflowCommandType } from '../../workflow/context';
import { globalRegistry } from '../../di/registry';
import { waiting } from '../../__tests__/support/waiting';
import type { TaskReference } from '../../di/types';
import type { TaskExecuteOptions } from '../../workflow/context';

const execution = {
  workflowId: 'wf-1',
  runId: 'run-1',
  workflowType: 'test-workflow',
  attempt: 1,
  namespace: 'default',
  taskQueue: 'test-queue',
};

/** Schedule the task and return the SCHEDULE_TASK command it emitted. */
async function schedule(ref: TaskReference<any, any>, options?: TaskExecuteOptions) {
  const ctx = new WorkflowContext(execution, false, '1.0.0', Date.now());
  expect(await waiting(ctx, ctx.executeTask(ref, {}, options))).toBe(
    `Waiting for task: ${ref.taskName}`
  );
  const [command] = ctx.takeCommands() as any[];
  expect(command.type).toBe(WorkflowCommandType.SCHEDULE_TASK);
  return command;
}

describe('task priority', () => {
  afterEach(() => globalRegistry.clear());

  it('is declared on task() and sent with the task', async () => {
    const ref = task({ name: 'urgent-refund', priority: 7, execute: async () => 'done' });

    expect(ref.priority).toBe(7);
    expect((await schedule(ref)).priority).toBe(7);
  });

  it('is declared on @Task() and sent with the task', async () => {
    @Tasks()
    class Refunds {
      @Task({ priority: 4 })
      async refund(): Promise<string> {
        return 'done';
      }
    }
    const refs = createTaskRefs(Refunds);

    expect((await schedule(refs.refund)).priority).toBe(4);
  });

  it('gives way to a priority passed for one call', async () => {
    const ref = task({ name: 'urgent-refund', priority: 7, execute: async () => 'done' });

    expect((await schedule(ref, { priority: 9 })).priority).toBe(9);
  });

  it('is left off when neither declares one, which the engine takes as 0', async () => {
    const ref = task({ name: 'plain-refund', execute: async () => 'done' });

    expect((await schedule(ref)).priority).toBeUndefined();
  });

  it.each([-1, 2 ** 32, 1.5, Number.NaN])('refuses %p, which the engine cannot carry', (bad) => {
    expect(() => task({ name: 'bad', priority: bad, execute: async () => 'done' })).toThrow(
      RangeError
    );
  });
});
