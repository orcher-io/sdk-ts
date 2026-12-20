/**
 * Guards a change to a workflow with `ctx.patched(id)`.
 *
 * A run whose history records steps the code has not reached yet passed the
 * patch's place on old code and keeps the old path. A run at the end of its
 * history (or new) takes the new one, and sdk-core has the engine record a
 * marker for it. A recorded marker answers true wherever the code asks. The
 * answer goes in its place among the steps, as sdk-core checks it.
 */

import { kernelCommands, loadActivation } from '../activation';
import { WorkflowCommandType, type WorkflowContext } from '../../workflow/context';
import { seedForLineage } from '../../workflow/kernel-random';
import {
  Command,
  Patch,
  StepIdScheme,
  type Resolution,
  type RunActivation,
} from '../../core/generated/kernel';
import { taskRef } from './support/fake-engine';

const LINEAGE = 'lineage-1';
const json = (value: unknown) => ({
  data: new TextEncoder().encode(JSON.stringify(value)),
  metadata: {},
});
const at = (ms: number) => ({ seconds: String(Math.floor(ms / 1000)), nanos: (ms % 1000) * 1e6 });

function settled(stepId: string, value: unknown): Resolution {
  return {
    stepId,
    at: at(2_000),
    replaying: true,
    sequence: '0',
    what: {
      oneofKind: 'step',
      step: {
        outcome: { result: { oneofKind: 'value', value: json(value) }, end: 1, attempts: 1 },
      },
    },
  };
}

/** A run under the kernel's scheme whose history settled `steps`. */
function loaded(steps: Record<string, unknown>, patches: string[] = []): WorkflowContext {
  const activation: RunActivation = {
    activationId: new Uint8Array([1]),
    run: {
      workflowId: 'order-7',
      runId: 'run-1',
      workflowType: 'checkout',
      taskQueue: 'orders',
      namespace: 'default',
    },
    resolutions: [
      {
        stepId: '',
        at: at(1_000),
        replaying: false,
        sequence: '0',
        what: {
          oneofKind: 'started',
          started: {
            input: [json({})],
            attempt: 1,
            startedAt: at(1_000),
            randomSeed: seedForLineage(LINEAGE),
            headers: {},
            stepIds: StepIdScheme.KERNEL,
            historyLineage: LINEAGE,
          },
        },
      },
      ...Object.entries(steps).map(([id, value]) => settled(id, value)),
    ],
    queries: [],
    recordedPatches: patches,
    recordedSteps: Object.keys(steps),
    continues: false,
    resumesAfter: '0',
    mode: 0,
    hold: false,
    releaseRuns: [],
  };
  return loadActivation(activation, 'default').context;
}

/** The calls the code made, as the activation's answer sends them. */
function shown(ctx: WorkflowContext): Array<[string, string, boolean]> {
  return kernelCommands(ctx.takeCommands(), ctx.takeReached()).map((call) => {
    const what = call.what;
    const label =
      what.oneofKind === 'patch'
        ? `patch ${what.patch.patchId}=${what.patch.taken}`
        : what.oneofKind === 'recordValue'
          ? `value ${call.stepId}`
          : what.oneofKind === 'completeRun'
            ? 'complete'
            : call.stepId;
    return [call.seq, label, call.satisfied];
  });
}

describe('ctx.patched', () => {
  it('takes the new path in a new run, and repeats its first answer', async () => {
    const ctx = loaded({});
    expect(ctx.patched('fraud-check')).toBe(true);
    // A new step: the run waits for it, so it is not awaited here.
    void ctx.executeTask(taskRef('check_fraud'), 1).catch(() => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.patched('fraud-check')).toBe(true);
    expect(shown(ctx)).toEqual([
      ['0', 'patch fraud-check=true', false],
      ['0', 'task-0', false],
    ]);
  });

  it('keeps the old path in a run whose history passed the patch', async () => {
    const ctx = loaded({ 'task-0': 1, 'task-1': 2 });
    await ctx.executeTask(taskRef('charge'), 1);
    expect(ctx.patched('fraud-check')).toBe(false);
    await ctx.executeTask(taskRef('ship'), 1);
    expect(shown(ctx)).toEqual([
      ['0', 'task-0', true],
      ['1', 'patch fraud-check=false', false],
      ['1', 'task-1', true],
    ]);
  });

  it('takes the new path at the end of history, after a value read back', async () => {
    const ctx = loaded({ 'task-0': 1, 'value-1': 7 });
    await ctx.executeTask(taskRef('charge'), 1);
    expect(await ctx.execute('pick', async () => 99)).toBe(7);
    expect(ctx.patched('fraud-check')).toBe(true);
    expect(shown(ctx)).toEqual([
      ['0', 'task-0', true],
      ['1', 'value value-1', true],
      ['2', 'patch fraud-check=true', false],
    ]);
  });

  it('answers true for a recorded marker wherever the code asks', () => {
    const ctx = loaded({ 'task-0': 1, 'task-1': 2 }, ['fraud-check']);
    expect(ctx.patched('fraud-check')).toBe(true);
    expect(ctx.patched('other')).toBe(false);
  });

  it('goes ahead of the command that ends the run', () => {
    const calls = kernelCommands(
      [{ type: WorkflowCommandType.COMPLETE_WORKFLOW, sequence: 0, result: null }],
      [{ id: 'fraud-check', kind: 'patch', taken: true, sequence: 3 }]
    );
    expect(calls.map((c) => [c.seq, c.what.oneofKind])).toEqual([
      ['3', 'patch'],
      ['0', 'completeRun'],
    ]);
    expect(calls[0]).toEqual(
      Command.create({
        seq: '3',
        what: { oneofKind: 'patch', patch: Patch.create({ patchId: 'fraud-check', taken: true }) },
      })
    );
  });

  it('refuses an empty patch id', () => {
    expect(() => loaded({}).patched('')).toThrow();
  });
});
