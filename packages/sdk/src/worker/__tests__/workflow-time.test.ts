/**
 * Workflow time comes from the journal, so a replay reads the same time at
 * each point in the code as the run it replays.
 */

import { Duration } from '../../workflow/types';
import { WorkflowTime } from '../../workflow/time';
import { FakeEngine, completion, runToCompletion, runner, taskRef } from './support/fake-engine';

// A worker connects to nothing until run(), which none of these call.
jest.mock('../../core/native', () => ({
  getNativeModule: jest.fn(() => ({})),
  isNativeAvailable: jest.fn(() => true),
}));

describe('workflow time', () => {
  it('comes from the journal and is the same on every replay', async () => {
    const readings: Array<[string, number]> = [];
    const activate = runner(async (ctx) => {
      const read = (label: string, value: number) => {
        readings.push([label, value]);
        return value;
      };
      const started = read('started', ctx.time.now().getTime());
      await ctx.executeTask(taskRef('step_a'), 1);
      const afterTask = read('after task', ctx.time.now().getTime());
      await ctx.sleep(Duration.fromSeconds(60));
      const afterTimer = read('after timer', ctx.time.now().getTime());
      await ctx.execute('closure_c', async () => 1);
      const afterClosure = read('after closure', ctx.time.now().getTime());
      const elapsed = read('elapsed', ctx.time.elapsed().toSeconds());
      return [
        started,
        afterTask,
        afterTimer,
        afterClosure,
        elapsed,
        ctx.time.startedAt().getTime(),
      ];
      // Replayed from the start on every activation, so each reading is taken
      // again by each replay.
    }, 0);
    const engine = new FakeEngine();

    const { output } = await runToCompletion(activate, engine);

    // Journal entries: 0 started, 1 task scheduled, 2 task completed,
    // 3 timer started, 4 timer fired, 5 closure recorded.
    const started = engine.entryMs(0);
    const taskCompleted = engine.entryMs(2);
    const timerFired = engine.entryMs(4);
    // A closure runs inline, so it moves nothing: the activation that ran it
    // and the replays that read its journaled result must agree.
    const expected = [
      started,
      taskCompleted,
      timerFired,
      timerFired,
      (timerFired - started) / 1000,
      started,
    ];
    expect(output).toEqual(expected);

    // Every activation that got as far as a reading took the same one.
    expect(readings.length).toBeGreaterThan(5);
    for (const [label, value] of readings) {
      expect([label, value]).toEqual(readings.find(([l]) => l === label));
    }

    // Replayed later against the same journal, it reads the same times: the
    // wall clock has moved on and the workflow's clock has not.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(completion(await activate(engine))).toEqual(expected);
  });

  it("reads the journal's times in a run the worker holds", async () => {
    const activate = runner(async (ctx) => {
      const started = ctx.time.now().getTime();
      await ctx.executeTask(taskRef('step_a'), 1);
      const afterTask = ctx.time.now().getTime();
      await ctx.sleep(Duration.fromSeconds(60));
      const afterTimer = ctx.time.now().getTime();
      await ctx.execute('closure_c', async () => 1);
      return [started, afterTask, afterTimer, ctx.time.now().getTime()];
    }, 16);
    const engine = new FakeEngine();

    const { output } = await runToCompletion(activate, engine);

    expect(output).toEqual([
      engine.entryMs(0),
      engine.entryMs(2),
      engine.entryMs(4),
      engine.entryMs(4),
    ]);
    // Every activation after the first went out as a continuation.
    expect(engine.continued).toEqual([false, true, true]);
  });

  it('moves to the time an event was journaled when the workflow takes it', async () => {
    const activate = runner(async (ctx) => {
      await ctx.waitForEvent('go');
      return ctx.time.now().getTime();
    });
    const engine = new FakeEngine();
    engine.apply(await activate(engine));
    engine.deliverEvent('go', 1);

    const { output } = await runToCompletion(activate, engine);

    expect(output).toBe(engine.entryMs(1));
  });
});

describe('WorkflowTime', () => {
  it('moves forward only, and measures elapsed time on its own clock', () => {
    const time = new WorkflowTime(1_000_000);
    expect(time.now().getTime()).toBe(1_000_000);

    time.advanceTo(1_090_000);
    time.advanceTo(1_030_000); // received out of journal order: ignored

    expect(time.now().getTime()).toBe(1_090_000);
    expect(time.startedAt().getTime()).toBe(1_000_000);
    expect(time.elapsed()).toEqual(Duration.fromSeconds(90));
    expect(time.hasElapsed(Duration.fromSeconds(90))).toBe(true);
    expect(time.hasElapsed(Duration.fromMilliseconds(90001))).toBe(false);
    expect(time.remaining(Duration.fromSeconds(100))).toEqual(Duration.fromSeconds(10));
    expect(time.remaining(Duration.fromSeconds(60))).toEqual(Duration.fromMilliseconds(0));
    expect(() => time.hasElapsed(90_000 as unknown as Duration)).toThrow(/takes a Duration/);
  });
});
