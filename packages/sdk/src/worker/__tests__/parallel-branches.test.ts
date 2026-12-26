/**
 * Branches run at once keep their step ids on every replay.
 *
 * Steps are numbered in the order the code reaches them. Branches whose
 * results were already in the journal used to go on in the order they were
 * called in, not the order their results came back in, so a replay reached
 * their next steps in another order than the first run did, and a step was
 * handed the journal's result of another branch's step. The worker now hands
 * the code the journal's outcomes one at a time, in the order the engine
 * recorded them.
 */

import type { WorkflowContext } from '../../workflow/context';
import { FakeEngine, activation, completion, taskRef } from './support/fake-engine';

// A worker connects to nothing until run(), which none of these call.
jest.mock('../../core/native', () => ({
  getNativeModule: jest.fn(() => ({})),
  isNativeAvailable: jest.fn(() => true),
}));

const decode = (data: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(data));

/** Five customers at once: create an invoice, then pay it. */
const billing = async (ctx: WorkflowContext) =>
  Promise.all(
    [0, 1, 2, 3, 4].map(async (customer) => {
      const invoice = await ctx.executeTask(taskRef('create_invoice'), customer);
      return ctx.executeTask(taskRef('pay_invoice'), invoice);
    })
  );

describe.each([0, 16])('parallel branches, live runs %i', (liveRuns) => {
  it('hands each step its own result when results come back one by one, last first', async () => {
    const engine = new FakeEngine();
    const activate = activation(billing, liveRuns);
    // Tasks scheduled and not yet finished, oldest first.
    const pending: string[] = [];
    const scheduled = new Set<string>();
    // The invoice each pay step was scheduled with.
    const paid: unknown[] = [];
    let output: unknown;
    for (let i = 0; i < 20 && output === undefined; i++) {
      const result = await activate(engine);
      expect(result.error).toBeUndefined();
      // A run replayed from the start issues again the tasks still running.
      const fresh = result.commands.filter(
        (c) => !c.satisfied && c.what.oneofKind === 'runTask' && !scheduled.has(c.stepId)
      );
      for (const command of fresh) {
        if (command.what.oneofKind !== 'runTask') continue;
        scheduled.add(command.stepId);
        pending.push(command.stepId);
        if (command.what.runTask.taskType === 'pay_invoice') {
          paid.push(decode(command.what.runTask.input[0]!.data));
        }
      }
      engine.schedule(fresh);
      output = completion(result.commands);
      const last = pending.pop();
      if (last !== undefined) engine.finish(last);
    }

    // A task's result is its own step id: each branch paid the invoice of
    // its own create step, and every invoice was paid once.
    const created = engine.sent
      .filter((c) => c.what.oneofKind === 'runTask' && c.what.runTask.taskType === 'create_invoice')
      .map((c) => c.stepId);
    expect([...paid].sort()).toEqual([...created].sort());
    expect(new Set(paid).size).toBe(5);
    expect(output).toHaveLength(5);

    // A worker that never ran it replays the finished journal to the same end.
    const replay = await activation(billing, 0)(engine);
    expect(completion(replay.commands)).toEqual(output);
  });
});
