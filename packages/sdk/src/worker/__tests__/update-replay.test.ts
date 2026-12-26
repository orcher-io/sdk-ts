/**
 * What an update changes stays: an update the engine already answered runs
 * again where it came on every replay, as in every other SDK, so a query
 * after it and the workflow's result see what it set.
 */

import type { WorkflowContext } from '../../workflow/context';
import { FakeEngine, activation, completion } from './support/fake-engine';

// A worker connects to nothing until run(), which none of these call.
jest.mock('../../core/native', () => ({
  getNativeModule: jest.fn(() => ({})),
  isNativeAvailable: jest.fn(() => true),
}));

const decode = (data: number[] | Uint8Array): unknown =>
  JSON.parse(new TextDecoder().decode(Uint8Array.from(data)));

/** A cart that takes items by update until it is checked out. */
const cart = async (ctx: WorkflowContext) => {
  let total = 0;
  ctx.registerUpdateHandler('add', (amount: number) => {
    total += amount;
    return total;
  });
  ctx.registerQueryHandler('total', () => total);
  await ctx.waitForEvent('checkout');
  const first = total;
  await ctx.waitForEvent('checkout');
  return { first, last: total };
};

function updateAnswer(result: Awaited<ReturnType<ReturnType<typeof activation>>>): unknown {
  const [answer] = result.answer.updates;
  expect(answer?.answer.oneofKind).toBe('value');
  return answer?.answer.oneofKind === 'value' ? decode(answer.answer.value.data) : undefined;
}

function queryAnswer(result: Awaited<ReturnType<ReturnType<typeof activation>>>): unknown {
  const [answer] = result.answer.queries;
  expect(answer?.answer.oneofKind).toBe('value');
  return answer?.answer.oneofKind === 'value' ? decode(answer.answer.value.data) : undefined;
}

describe.each([0, 16])('updates on replay, live runs %i', (liveRuns) => {
  it('keeps what an update changed for the queries and the result after it', async () => {
    const engine = new FakeEngine();
    const activate = activation(cart, liveRuns);

    expect((await activate(engine)).error).toBeUndefined();

    engine.askUpdate('add', 5);
    expect(updateAnswer(await activate(engine))).toBe(5);
    engine.recordUpdate();

    engine.askQuery('total');
    expect(queryAnswer(await activate(engine))).toBe(5);

    // An update after an outcome runs after it, not before.
    engine.deliverEvent('checkout', null);
    engine.askUpdate('add', 2);
    expect(updateAnswer(await activate(engine))).toBe(7);
    engine.recordUpdate();

    engine.deliverEvent('checkout', null);
    const done = await activate(engine);
    expect(completion(done.commands)).toEqual({ first: 5, last: 7 });

    // A worker that never ran it replays the journal to the same end.
    const replay = await activation(cart, 0)(engine);
    expect(completion(replay.commands)).toEqual({ first: 5, last: 7 });
  });

  it('answers an update once, not again on every replay', async () => {
    const engine = new FakeEngine();
    const activate = activation(cart, liveRuns);
    await activate(engine);
    engine.askUpdate('add', 5);
    await activate(engine);
    engine.recordUpdate();
    engine.askQuery('total');
    const after = await activate(engine);
    expect(after.answer.updates).toEqual([]);
  });
});
