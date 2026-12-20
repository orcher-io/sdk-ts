/**
 * Each finished closure's result is handed to the worker host at once.
 *
 * A closure's result reached the engine only with the activation's answer, so
 * a worker that died later in the activation ran every finished closure again
 * (sdk-core#190). The worker now hands the host the calls made so far as each
 * closure finishes; the host sends the new results on to the engine.
 */

import { Worker } from '../worker';
import type { WorkflowContext } from '../../workflow/context';
import { getNativeModule } from '../../core/native';
import { RunActivationResult, type RunActivation } from '../../core/generated/kernel';

jest.mock('../../core/native', () => ({
  getNativeModule: jest.fn(() => ({})),
  isNativeAvailable: jest.fn(() => true),
}));

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const at = (ms: number) => ({ seconds: String(Math.floor(ms / 1000)), nanos: (ms % 1000) * 1e6 });

const twoClosures = async (ctx: WorkflowContext) => {
  const first = await ctx.execute('first', async () => 1);
  const second = await ctx.execute('second', async () => 2);
  return first + second;
};
Object.defineProperty(twoClosures, 'name', { value: 'closures-ahead' });

const activation: RunActivation = {
  activationId: new Uint8Array([1, 2, 3]),
  run: {
    workflowId: 'order-7',
    runId: 'run-1',
    workflowType: 'closures-ahead',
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
          input: [{ data: new TextEncoder().encode('null'), metadata: {} }],
          attempt: 1,
          startedAt: at(1_000),
          randomSeed: new Uint8Array(),
          headers: {},
          stepIds: 0,
          historyLineage: '',
        },
      },
    },
  ],
  queries: [],
  recordedPatches: [],
  recordedSteps: [],
  continues: false,
  resumesAfter: '0',
  mode: 0,
  hold: false,
  releaseRuns: [],
};

function worker(): Worker {
  return new Worker({
    serverUrl: 'http://localhost:1',
    namespace: 'default',
    taskQueue: 'orders',
    workflows: [twoClosures],
    tasks: [],
    logger: silent,
  });
}

/** The recorded values an answer carries, as (seq, value). */
const values = (answer: RunActivationResult) =>
  answer.outcome.oneofKind === 'commands'
    ? answer.outcome.commands.commands
        .filter((c) => c.what.oneofKind === 'recordValue')
        .map((c) => {
          const outcome =
            c.what.oneofKind === 'recordValue' ? c.what.recordValue.outcome : undefined;
          const data =
            outcome?.result.oneofKind === 'value' ? outcome.result.value.data : undefined;
          return [c.seq, new TextDecoder().decode(data)];
        })
    : [];

describe('a finished closure', () => {
  it('is handed to the host at once, with the calls before it', async () => {
    const handed: RunActivationResult[] = [];
    (getNativeModule as jest.Mock).mockReturnValue({
      hostCheckpointActivation: jest.fn((_host: unknown, progress: Uint8Array) => {
        handed.push(RunActivationResult.fromBinary(progress));
      }),
    });

    const answer = await worker().runActivation(activation, {} as any);

    expect(handed.map(values)).toEqual([
      [['0', '1']],
      [
        ['0', '1'],
        ['1', '2'],
      ],
    ]);
    expect(handed.every((h) => h.activationId.join() === '1,2,3')).toBe(true);
    // The answer still carries every call.
    expect(values(answer)).toEqual([
      ['0', '1'],
      ['1', '2'],
    ]);
  });

  it('changes nothing when the host refuses the handover', async () => {
    (getNativeModule as jest.Mock).mockReturnValue({
      hostCheckpointActivation: jest.fn(() => {
        throw new Error('no activation with this id is held');
      }),
    });

    const answer = await worker().runActivation(activation, {} as any);

    expect(answer.outcome.oneofKind).toBe('commands');
    expect(values(answer)).toEqual([
      ['0', '1'],
      ['1', '2'],
    ]);
  });

  it('is not handed over without a host', async () => {
    const checkpoint = jest.fn();
    (getNativeModule as jest.Mock).mockReturnValue({ hostCheckpointActivation: checkpoint });

    await worker().runActivation(activation);

    expect(checkpoint).not.toHaveBeenCalled();
  });
});
