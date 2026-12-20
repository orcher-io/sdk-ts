/**
 * Verify activations: a release check replays a run's code against its
 * history and runs nothing the history does not record (sdk-core's
 * `docs/workflow-versioning.md`, Release check).
 */

import { loadActivation } from '../activation';
import type { WorkflowContext } from '../../workflow/context';
import { seedForLineage } from '../../workflow/kernel-random';
import {
  ActivationMode,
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
function loaded(steps: Record<string, unknown>, verify: boolean): WorkflowContext {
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
    recordedPatches: [],
    recordedSteps: Object.keys(steps),
    continues: false,
    resumesAfter: '0',
    mode: verify ? ActivationMode.VERIFY : ActivationMode.NORMAL,
    hold: false,
    releaseRuns: [],
  };
  return loadActivation(activation, 'default').context;
}

describe('a verify activation', () => {
  it('reads a recorded value back without running the closure', async () => {
    const ctx = loaded({ 'task-0': 1, 'value-1': 7 }, true);
    await ctx.executeTask(taskRef('charge'), 1);
    const ran: string[] = [];
    expect(
      await ctx.execute('pick', async () => {
        ran.push('pick');
        return 99;
      })
    ).toBe(7);
    expect(ran).toEqual([]);
  });

  it('runs no closure past the history, and issues nothing for it', async () => {
    const ctx = loaded({ 'task-0': 1 }, true);
    await ctx.executeTask(taskRef('charge'), 1);
    const ran: string[] = [];
    void ctx.execute('charge', async () => {
      ran.push('charge');
      return 1;
    });
    await ctx.whenSuspended();
    expect(ran).toEqual([]);
    expect(ctx.takeCommands()).toEqual([]);
  });

  it('is an ordinary activation otherwise: the closure runs', async () => {
    const ctx = loaded({ 'task-0': 1 }, false);
    await ctx.executeTask(taskRef('charge'), 1);
    expect(await ctx.execute('charge', async () => 5)).toBe(5);
  });
});
