/**
 * Live runs: the worker holds a run's code where it waits, and the run's next
 * activation, a continuation carrying only the new outcomes, lets the code go
 * on from there. What the engine is sent must be what a full replay sends.
 */

import { Duration } from '../../workflow/types';
import type { WorkflowContext } from '../../workflow/context';
import { ActivationMode, ProtocolErrorKind, type RunActivation } from '../../core/generated/kernel';
import { LiveRuns } from '../live-runs';
import {
  FakeEngine,
  activation,
  completion,
  runToCompletion,
  runner,
  taskRef,
  workerFor,
} from './support/fake-engine';

// A worker connects to nothing until run(), which none of these call.
jest.mock('../../core/native', () => ({
  getNativeModule: jest.fn(() => ({})),
  isNativeAvailable: jest.fn(() => true),
}));

/** Tasks, a timer, a closure, an event with a deadline, and a loop. */
const workflow = async (ctx: WorkflowContext) => {
  const results: unknown[] = [];
  for (let i = 0; i < 3; i++) {
    results.push(await ctx.executeTask(taskRef('charge'), i));
  }
  await ctx.sleep(Duration.fromSeconds(30));
  results.push(await ctx.execute('note', async () => 'noted'));
  const [a, b] = await Promise.all([
    ctx.executeTask(taskRef('left'), 1),
    ctx.executeTask(taskRef('right'), 2),
  ]);
  results.push(a, b);
  results.push(await ctx.waitForEventWithTimeout('approve', Duration.fromMilliseconds(5_000)));
  return results;
};

const heldRun = (runId: string) => ({
  runId,
  context: {} as WorkflowContext,
  code: {},
  lastSequence: 1,
});

describe('live runs', () => {
  it('sends the engine what a full replay sends, activation by activation', async () => {
    const replayed = new FakeEngine();
    const held = new FakeEngine();
    const full = await runToCompletion(runner(workflow, 0), replayed);
    const live = await runToCompletion(runner(workflow, 16), held);

    expect(live).toEqual(full);
    expect(held.sent).toEqual(replayed.sent);
    // The first activation runs the code; every later one continues it.
    expect(held.continued[0]).toBe(false);
    expect(held.continued.slice(1).every((c) => c)).toBe(true);
    expect(held.continued.length).toBeGreaterThan(3);
  });

  it('takes an event in a continuation', async () => {
    const engine = new FakeEngine();
    const activate = activation(async (ctx) => {
      const first = await ctx.executeTask(taskRef('charge'), 1);
      const approval = await ctx.waitForEvent<{ ok: boolean }>('approve');
      return [first, approval];
    }, 16);
    engine.apply((await activate(engine)).commands);
    engine.apply((await activate(engine)).commands);
    engine.deliverEvent('approve', { ok: true });

    const done = await activate(engine);

    expect(engine.continued).toEqual([false, true, true]);
    expect(done.commands.at(-1)?.what.oneofKind).toBe('completeRun');
  });

  it('leaves a held run as it was through a release check of it', async () => {
    // A verify activation replays the run under the code being checked,
    // which need not be the code running it: the run's held code stays, and
    // goes on running the closures its history does not record.
    let ran = 0;
    const worker = workerFor(async (ctx) => {
      const charged = await ctx.executeTask(taskRef('charge'), 1);
      const picked = await ctx.execute('pick', async () => {
        ran += 1;
        return 7;
      });
      return [charged, picked];
    }, 16);
    const engine = new FakeEngine();
    const first = await engine.answer(worker, engine.activation(), true);
    if (first.outcome.oneofKind !== 'commands') throw new Error('no commands');
    engine.apply(first.outcome.commands.commands);

    await worker.runActivation({ ...engine.activation(), mode: ActivationMode.VERIFY });
    expect(ran).toBe(0);
    const done = await engine.answer(worker, engine.activation(), true);

    expect(engine.continued.at(-1)).toBe(true);
    expect(ran).toBe(1);
    if (done.outcome.oneofKind !== 'commands') throw new Error('no commands');
    expect((completion(done.outcome.commands.commands) as unknown[])[1]).toBe(7);
  });

  it('answers a continuation of a run it does not hold RUN_NOT_HELD', async () => {
    const worker = workerFor(async (ctx) => ctx.executeTask(taskRef('charge'), 1), 16);
    const engine = new FakeEngine();
    const continuation: RunActivation = {
      ...engine.activation(),
      resolutions: [],
      continues: true,
      resumesAfter: '1',
    };

    const answer = await worker.runActivation(continuation);

    expect(answer.outcome.oneofKind).toBe('protocolError');
    if (answer.outcome.oneofKind === 'protocolError') {
      expect(answer.outcome.protocolError.kind).toBe(ProtocolErrorKind.RUN_NOT_HELD);
    }
  });

  it('answers RUN_NOT_HELD when its count of outcomes differs, and drops the run', async () => {
    const worker = workerFor(async (ctx) => {
      await ctx.executeTask(taskRef('charge'), 1);
      return ctx.executeTask(taskRef('ship'), 2);
    }, 16);
    const engine = new FakeEngine();
    const first = await worker.runActivation(engine.activation());
    expect(first.outcome.oneofKind).toBe('commands');

    const skewed = await worker.runActivation({
      ...engine.activation(),
      resolutions: [],
      continues: true,
      resumesAfter: '7',
    });
    const after = await worker.runActivation({
      ...engine.activation(),
      resolutions: [],
      continues: true,
      resumesAfter: '1',
    });

    for (const answer of [skewed, after]) {
      expect(
        answer.outcome.oneofKind === 'protocolError' && answer.outcome.protocolError.kind
      ).toBe(ProtocolErrorKind.RUN_NOT_HELD);
    }
  });

  it('sends a continuation that asks to cancel whole', async () => {
    const worker = workerFor(async (ctx) => ctx.executeTask(taskRef('charge'), 1), 16);
    const engine = new FakeEngine();
    await worker.runActivation(engine.activation());

    const answer = await worker.runActivation({
      ...engine.activation(),
      resolutions: [
        {
          stepId: '',
          replaying: false,
          sequence: '2',
          what: { oneofKind: 'cancel', cancel: { reason: 'stop' } },
        } as any,
      ],
      continues: true,
      resumesAfter: '1',
    });

    expect(answer.outcome.oneofKind === 'protocolError' && answer.outcome.protocolError.kind).toBe(
      ProtocolErrorKind.RUN_NOT_HELD
    );
  });

  it('counts the steps of earlier activations when a held run asks patched()', async () => {
    const answers: boolean[] = [];
    const run = async (ctx: WorkflowContext) => {
      await ctx.executeTask(taskRef('charge'), 1);
      answers.push(ctx.patched('fraud-check'));
      return true;
    };
    // The history records the step the run issued, as the kernel sends it.
    const engine = new FakeEngine();
    const withMarks = (activate: ReturnType<typeof activation>) => {
      const original = engine.activation.bind(engine);
      engine.activation = () => ({
        ...original(),
        recordedSteps: engine.sent.map((c) => c.stepId).filter((id) => id !== ''),
      });
      return activate;
    };
    const activate = withMarks(activation(run, 16));
    engine.apply((await activate(engine)).commands);
    await activate(engine);

    expect(engine.continued).toEqual([false, true]);
    // Every step the history records was issued before the call, as a full
    // replay would count it.
    expect(answers).toEqual([true]);
  });

  it('holds every run sdk-core says to, dropping none on its own', () => {
    const runs = new LiveRuns(1);
    runs.keep(heldRun('a'));
    runs.keep(heldRun('b'));

    // sdk-core decides which runs are held: a cap below the active runs does
    // not trade them away.
    expect(runs.size).toBe(2);
    expect(runs.take('a')?.runId).toBe('a');
  });

  it('drops the runs sdk-core releases', () => {
    const runs = new LiveRuns(2);
    runs.keep(heldRun('a'));
    runs.keep(heldRun('b'));
    runs.release(['a', 'c']);

    expect(runs.size).toBe(1);
    expect(runs.take('a')).toBeUndefined();
    expect(runs.take('b')?.runId).toBe('b');
  });

  it('answers a continuation of a run sdk-core released RUN_NOT_HELD', async () => {
    const worker = workerFor(async (ctx) => {
      await ctx.executeTask(taskRef('charge'), 1);
      return ctx.executeTask(taskRef('ship'), 2);
    }, 16);
    const engine = new FakeEngine();
    const first = await worker.runActivation(engine.activation());
    expect(first.outcome.oneofKind).toBe('commands');

    // Another run's activation tells the worker to release this one.
    const other = engine.activation();
    await worker.runActivation({
      ...other,
      run: { ...other.run!, runId: 'other' },
      releaseRuns: ['run-replay'],
    });
    const after = await worker.runActivation({
      ...engine.activation(),
      resolutions: [],
      continues: true,
      resumesAfter: '1',
    });

    expect(after.outcome.oneofKind === 'protocolError' && after.outcome.protocolError.kind).toBe(
      ProtocolErrorKind.RUN_NOT_HELD
    );
  });

  it('holds no run sdk-core does not say to hold', async () => {
    const worker = workerFor(async (ctx) => {
      await ctx.executeTask(taskRef('charge'), 1);
      return ctx.executeTask(taskRef('ship'), 2);
    }, 16);
    const engine = new FakeEngine();
    const first = await worker.runActivation({ ...engine.activation(), hold: false });
    expect(first.outcome.oneofKind).toBe('commands');

    const after = await worker.runActivation({
      ...engine.activation(),
      resolutions: [],
      continues: true,
      resumesAfter: '1',
    });

    expect(after.outcome.oneofKind === 'protocolError' && after.outcome.protocolError.kind).toBe(
      ProtocolErrorKind.RUN_NOT_HELD
    );
  });
});
