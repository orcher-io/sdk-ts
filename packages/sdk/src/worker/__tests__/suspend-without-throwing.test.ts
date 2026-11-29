/**
 * A step that has to wait throws nothing into the workflow's code.
 *
 * A waiting step used to throw a suspension, which every `catch` took for an
 * error: a workflow that undid its work in a `catch` undid it each time a
 * step was merely waiting, and its `finally` ran on every activation. The
 * step's promise now does not settle, so only a real outcome reaches the code
 * around it (sdk-ts#25).
 */

import { FakeEngine, issuedSteps, runToCompletion, runner, taskRef } from './support/fake-engine';

// A worker connects to nothing until run(), which none of these call.
jest.mock('../../core/native', () => ({
  getNativeModule: jest.fn(() => ({})),
  isNativeAvailable: jest.fn(() => true),
}));

describe('a step that has to wait', () => {
  it('does not run the catch block around it', async () => {
    const activate = runner(async (ctx) => {
      try {
        const charged = await ctx.executeTask<number, string>(taskRef('charge'), 1);
        return await ctx.executeTask<string, string>(taskRef('ship'), charged);
      } catch (err) {
        // What a workflow does when a step really fails.
        await ctx.executeTask(taskRef('refund'), 1);
        throw err;
      }
    });

    const { issued, output } = await runToCompletion(activate, new FakeEngine());

    expect(output).toBe('ship_1');
    expect(issued).toEqual([
      ['task', 'charge_0', 'charge'],
      ['task', 'ship_1', 'ship'],
    ]);
  });

  it('does not run the finally block around it until the step is done', async () => {
    let released = 0;
    const activate = runner(async (ctx) => {
      try {
        return await ctx.executeTask<number, string>(taskRef('charge'), 1);
      } finally {
        released += 1;
      }
    });

    const { output } = await runToCompletion(activate, new FakeEngine());

    expect(output).toBe('charge_0');
    // Once, in the activation that had the task's result: not also in the
    // one that scheduled it.
    expect(released).toBe(1);
  });

  it('keeps Promise.allSettled waiting for every step', async () => {
    const activate = runner(async (ctx) => {
      const settled = await Promise.allSettled([
        ctx.executeTask<number, string>(taskRef('left'), 1),
        ctx.executeTask<number, string>(taskRef('right'), 2),
      ]);
      return settled.map((one) => (one.status === 'fulfilled' ? one.value : one.status));
    });
    const engine = new FakeEngine();

    // Both are scheduled by the first activation, and nothing is concluded
    // from a step that is only waiting.
    const first = await activate(engine);
    expect(issuedSteps(first)).toEqual([
      ['task', 'left_0', 'left'],
      ['task', 'right_1', 'right'],
    ]);
    engine.apply(first);

    const { output } = await runToCompletion(activate, engine);
    expect(output).toEqual(['left_0', 'right_1']);
  });

  it('schedules every branch of a Promise.all in one activation', async () => {
    const activate = runner(async (ctx) => {
      const [a, b] = await Promise.all([
        (async () => {
          const one = await ctx.executeTask<number, string>(taskRef('a1'), 1);
          return ctx.executeTask<string, string>(taskRef('a2'), one);
        })(),
        ctx.executeTask<number, string>(taskRef('b'), 2),
      ]);
      return [a, b];
    });
    const engine = new FakeEngine();

    const first = await activate(engine);
    expect(issuedSteps(first)).toEqual([
      ['task', 'a1_0', 'a1'],
      ['task', 'b_1', 'b'],
    ]);
    engine.apply(first);

    const { issued, output } = await runToCompletion(activate, engine);
    expect(issued).toEqual([['task', 'a2_2', 'a2']]);
    expect(output).toEqual(['a2_2', 'b_1']);
  });

  it('lets a race between two waits wait', async () => {
    const activate = runner(async (ctx) => {
      return Promise.race([
        ctx.executeTask<number, string>(taskRef('slow'), 1),
        ctx.executeTask<number, string>(taskRef('fast'), 2),
      ]);
    });

    const { output } = await runToCompletion(activate, new FakeEngine());

    // The first of them in the workflow's order, once both have a result.
    expect(output).toBe('slow_0');
  });
});
