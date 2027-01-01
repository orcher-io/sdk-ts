import { TestWorkflowEnvironment } from '../environment';
import { TestExecutor } from '../executor';
import { TimeController } from '../time/controller';
import { MockTaskRegistry } from '../mocks/task-registry';
import { Duration } from '../../workflow/types';
import type { WorkflowContext } from '../../workflow/context';

const workflowId = 'approval';
const start = new Date('2026-01-01T00:00:00Z');

describe('the test clock in a workflow', () => {
  let env: TestWorkflowEnvironment;

  beforeEach(async () => {
    env = await TestWorkflowEnvironment.create({ initialTime: start });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('records a named sleep and fires it at its deadline', async () => {
    const run = env.startWorkflow(
      async (ctx: WorkflowContext) => {
        await ctx.sleepWithId('retry', Duration.fromSeconds(5));
        return ctx.time.now();
      },
      undefined,
      { workflowId }
    );
    await env.advanceTime(Duration.fromMilliseconds(4999));
    const trace = env.getExecutionTrace(workflowId)!;
    const fireAt = new Date(start.getTime() + 5000);
    expect(trace.timers).toMatchObject([
      { id: 'retry', duration: Duration.fromSeconds(5), fireAt, fired: false },
    ]);
    await env.advanceTime(Duration.fromMilliseconds(1));
    await expect(run).resolves.toEqual(fireAt);
    expect(trace.timers[0]?.fired).toBe(true);
  });

  it('rejects an empty timer id or negative delay before scheduling', async () => {
    const sleep = (id: string, ms: number) =>
      env.executeWorkflow(
        (ctx: WorkflowContext) => ctx.sleepWithId(id, Duration.fromMilliseconds(ms)),
        undefined
      );
    await expect(sleep('  ', 1)).rejects.toThrow('non-empty timer ID');
    await expect(sleep('retry', -1)).rejects.toThrow('non-negative duration');
  });

  it('says nothing arrived at the deadline on the test clock', async () => {
    const run = env.startWorkflow(async (ctx: WorkflowContext) => {
      const result = await ctx.waitForEventWithTimeout('approved', Duration.fromHours(1));
      return { result, time: ctx.time.now() };
    }, undefined);
    await env.advanceTime(Duration.fromHours(1));
    await expect(run).resolves.toEqual({
      result: { arrived: false },
      time: new Date(start.getTime() + 3600000),
    });
  });

  it('rejects a non-positive timeout', async () => {
    await expect(
      env.executeWorkflow(
        (ctx: WorkflowContext) =>
          ctx.waitForEventWithTimeout('approved', Duration.fromMilliseconds(0)),
        undefined
      )
    ).rejects.toThrow('greater than 0');
  });
});

describe('event delivery with a deadline', () => {
  const event = 'approved';
  // The payload, or null at the deadline.
  const wait = async (ctx: WorkflowContext) => {
    const got = await ctx.waitForEventWithTimeout<string>(event, Duration.fromMilliseconds(1000));
    return got.arrived ? got.value : null;
  };

  function setup() {
    const clock = new TimeController(start);
    const executor = new TestExecutor(new MockTaskRegistry(), clock);
    const send = (data: string) => executor.deliverEvent(workflowId, event, data);
    return { clock, executor, send };
  }

  it('cancels the timer when an event arrives first', async () => {
    const { clock, executor, send } = setup();
    const run = executor.execute(wait, undefined, { workflowId });
    await clock.advance(Duration.fromMilliseconds(999));
    send('yes');
    await expect(run).resolves.toBe('yes');
    expect(clock.getPendingTimerCount()).toBe(0);
  });

  it('consumes a queued event without starting a timer', async () => {
    const { clock, executor, send } = setup();
    send('already here');
    await expect(executor.execute(wait, undefined, { workflowId })).resolves.toBe('already here');
    expect(clock.getPendingTimerCount()).toBe(0);
  });

  it('expires only the matching waiter when two waits share a name', async () => {
    const { clock, executor, send } = setup();
    const run = executor.execute(
      (ctx: WorkflowContext) =>
        Promise.all([ctx.waitForEvent<string>(event), wait(ctx), ctx.waitForEvent<string>(event)]),
      undefined,
      { workflowId }
    );
    await clock.advance(Duration.fromSeconds(1));
    send('first');
    send('last');
    await expect(run).resolves.toEqual(['first', null, 'last']);
  });

  it('leaves a late event for the next wait on the same name', async () => {
    const { clock, executor, send } = setup();
    const run = executor.execute(
      async (ctx: WorkflowContext) => [await wait(ctx), await wait(ctx)],
      undefined,
      { workflowId }
    );
    await clock.advance(Duration.fromSeconds(1));
    send('next');
    await clock.advance(Duration.fromSeconds(1));
    await expect(run).resolves.toEqual([null, 'next']);
  });
});
