/**
 * Streams, both ways.
 *
 * A running task writes to its workflow run's streams with
 * `ctx.stream(name).write(value)`, an exclusive actor operation to its actor
 * instance's. A client reads either with `stream(name)`: live, from an
 * offset, following a run into the run that continues it.
 */

import { Worker } from '../worker';
import { getNativeModule } from '../../core/native';
import {
  HeartbeatAnswer,
  StreamAppend,
  StreamAppended,
  TaskAssignment,
  TaskOutcome,
} from '../../core/generated/host';
import { ClientAnswer, ClientCall, type StreamChunks } from '../../core/generated/client';
import type { Logger } from '../types';
import type { TaskContext } from '../../task/context';
import { ActorContext } from '../../actor/context';
import { WorkflowHandle } from '../../client/workflow-handle';
import { StreamReader, StreamWriter } from '../../stream';
import { Duration } from '../../workflow/types';

// A worker connects to nothing until run(), which none of these call.
jest.mock('../../core/native', () => ({
  getNativeModule: jest.fn(() => ({})),
  isNativeAvailable: jest.fn(() => true),
}));

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A worker host that keeps every append, asking to cancel once `cancelAfter` are in. */
function host(cancelAfter?: number) {
  const appends: StreamAppend[] = [];
  const next = new Map<string, number>();
  const appendStream = jest.fn(async (_host: unknown, bytes: Uint8Array) => {
    const append = StreamAppend.fromBinary(bytes);
    appends.push(append);
    const offsets = append.chunks.map((c) => {
      const offset = next.get(c.stream) ?? 0;
      next.set(c.stream, offset + 1);
      return String(offset);
    });
    return StreamAppended.toBinary({
      offsets,
      cancelRequested: cancelAfter !== undefined && appends.length >= cancelAfter,
    });
  });
  return { appends, appendStream };
}

async function run(
  task: (ctx: TaskContext) => Promise<unknown>,
  name: string,
  appendStream: jest.Mock
): Promise<TaskOutcome> {
  const worker = new Worker({
    serverUrl: 'http://localhost:1',
    namespace: 'default',
    taskQueue: 'q',
    workflows: [],
    tasks: [Object.defineProperty(task, 'name', { value: name })],
    logger: silent,
  });
  const outcomes: TaskOutcome[] = [];
  (getNativeModule as jest.Mock).mockReturnValue({
    hostCompleteTask: jest.fn(async (_host: unknown, outcome: Uint8Array) => {
      outcomes.push(TaskOutcome.fromBinary(outcome));
    }),
    hostHeartbeat: jest.fn(() => HeartbeatAnswer.toBinary({ cancelRequested: false })),
    hostTaskCancelled: jest.fn(() => new Promise(() => {})),
    hostAppendStream: appendStream,
  });
  const assignment = TaskAssignment.toBinary(
    TaskAssignment.create({
      token: encoder.encode('tok'),
      taskId: `${name}_0`,
      taskType: name,
      run: { workflowId: 'chat-1', runId: 'run-1', workflowType: 'support', taskQueue: 'q' },
      input: [{ data: encoder.encode('null'), metadata: {} }],
      attempt: 1,
    })
  );
  await (worker as any).handleTask({}, assignment);
  expect(outcomes).toHaveLength(1);
  return outcomes[0]!;
}

describe('a task writing streams', () => {
  it("writes its run's streams as JSON chunks, each at its offset", async () => {
    const { appends, appendStream } = host();
    const offsets: number[] = [];
    const outcome = await run(
      async (ctx) => {
        for (const token of ['Hel', 'lo']) {
          offsets.push(await ctx.stream('tokens').write(token));
        }
        offsets.push(await ctx.stream().write({ done: true }));
        return 'Hello';
      },
      'streamTokens',
      appendStream
    );
    expect(outcome.result.oneofKind).toBe('value');
    expect(offsets).toEqual([0, 1, 0]);
    expect(appends.map((a) => a.writer)).toEqual(
      Array(3).fill({ oneofKind: 'taskToken', taskToken: encoder.encode('tok') })
    );
    const chunks = appends.flatMap((a) =>
      a.chunks.map((c) => [c.stream, JSON.parse(decoder.decode(c.data!.data))])
    );
    expect(chunks).toEqual([
      ['tokens', 'Hel'],
      ['tokens', 'lo'],
      ['default', { done: true }],
    ]);
    expect(decoder.decode(appends[0]!.chunks[0]!.data!.metadata.encoding)).toBe('json');
  });

  it('is cancelled when the engine asks with a write', async () => {
    const { appendStream } = host(1);
    let cancelled: boolean | undefined;
    await run(
      async (ctx) => {
        await ctx.stream('tokens').write('x');
        cancelled = ctx.isCancelled();
        return null;
      },
      'cancelledByWrite',
      appendStream
    );
    expect(cancelled).toBe(true);
  });
});

describe('an actor operation writing streams', () => {
  it('writes as itself', async () => {
    const { appends, appendStream } = host();
    const ctx = new ActorContext(
      {
        actorName: 'Conversation',
        key: 'chat-1',
        operationName: 'say',
        operationId: 'op-1',
        executionId: 'exec-1',
        mode: 'exclusive' as any,
      },
      {} as any,
      (bytes) => appendStream({}, bytes)
    );
    expect(await ctx.stream('tokens').write('Hi')).toBe(0);
    expect(appends[0]!.writer).toEqual({
      oneofKind: 'actorOperation',
      actorOperation: { operationId: 'op-1', executionId: 'exec-1' },
    });
  });

  it('cannot write without a worker, and a stream needs a name', async () => {
    await expect(
      new StreamWriter('tokens', undefined, { oneofKind: undefined }).write(1)
    ).rejects.toThrow(/no streams/);
    expect(() => new StreamWriter(' ', undefined, { oneofKind: undefined })).toThrow(/name/);
  });
});

function chunks(first: number, values: unknown[], extra: Partial<StreamChunks> = {}): StreamChunks {
  return {
    chunks: values.map((v, i) => ({
      offset: String(first + i),
      data: encoder.encode(JSON.stringify(v)),
      attempt: 1,
      taskId: 't',
      operationId: '',
    })),
    nextOffset: String(first + values.length),
    closed: false,
    runId: '',
    successorRunId: '',
    firstAvailableOffset: '0',
    ...extra,
  };
}

describe('a client reading streams', () => {
  it('reads a run live and goes on into the run that continues it', async () => {
    const answers = [
      chunks(0, ['Hel'], { runId: 'run-1' }),
      chunks(1, [], { runId: 'run-1' }), // the wait ran out
      chunks(1, ['lo'], { runId: 'run-1', closed: true }),
      chunks(2, [], { runId: 'run-1', closed: true, successorRunId: 'run-2' }),
      chunks(0, ['!'], { runId: 'run-2', closed: true }),
      chunks(1, [], { runId: 'run-2', closed: true }),
    ];
    const calls: ClientCall[] = [];
    (getNativeModule as jest.Mock).mockReturnValue({
      clientCall: jest.fn(async (_client: unknown, bytes: Uint8Array) => {
        calls.push(ClientCall.fromBinary(bytes));
        return ClientAnswer.toBinary({
          answer: { oneofKind: 'streamChunks', streamChunks: answers.shift()! },
        });
      }),
    });
    const reader = new WorkflowHandle({} as any, 'chat-1').stream('tokens', {
      wait: Duration.fromHours(1),
    });
    const got: unknown[] = [];
    for await (const chunk of reader) {
      got.push([chunk.runId, chunk.offset, chunk.value]);
    }
    expect(got).toEqual([
      ['run-1', 0, 'Hel'],
      ['run-1', 1, 'lo'],
      ['run-2', 0, '!'],
    ]);
    expect(reader.closed).toBe(true);
    const reads = calls.map((c) => (c.call as any).readStream);
    expect(reads.map((r: any) => [r.owner.workflow.runId, r.offset])).toEqual([
      ['', '0'],
      ['', '1'],
      ['', '1'],
      ['', '2'],
      ['run-2', '0'],
      ['run-2', '1'],
    ]);
    expect(reads[0].stream).toBe('tokens');
    expect(reads[0].wait).toEqual({ seconds: '300', nanos: 0 });
  });

  it('resumes from an offset and can stay on its run', async () => {
    const answers = [
      chunks(7, ['x'], { closed: true }),
      chunks(8, [], { closed: true, successorRunId: 'r2' }),
    ];
    const reader = new StreamReader(
      async () => answers.shift()!,
      { oneofKind: 'workflow', workflow: { workflowId: 'chat-1', runId: 'r1' } },
      'default',
      { offset: 7 },
      false
    );
    const offsets: number[] = [];
    for await (const chunk of reader) offsets.push(chunk.offset);
    expect(offsets).toEqual([7]);
    expect(reader.nextOffset).toBe(8);
  });

  it("reads an actor's stream whole or for one operation", async () => {
    const reads: any[] = [];
    const answers = [
      chunks(0, ['a']),
      chunks(0, ['b'], { closed: true }),
      chunks(1, [], { closed: true }),
    ];
    const read = async (r: any) => {
      reads.push(r);
      return answers.shift()!;
    };
    const whole = new StreamReader(
      read,
      { oneofKind: 'actor', actor: { actorName: 'Conversation', key: 'chat-1', operationId: '' } },
      'tokens',
      {},
      false
    );
    expect((await whole.read()).map((c) => c.value)).toEqual(['a']);
    const turn = new StreamReader(
      read,
      {
        oneofKind: 'actor',
        actor: { actorName: 'Conversation', key: 'chat-1', operationId: 'op-2' },
      },
      'tokens',
      {},
      false
    );
    const values: unknown[] = [];
    for await (const chunk of turn) values.push(chunk.value);
    expect(values).toEqual(['b']);
    expect(reads.map((r) => r.owner.actor.operationId)).toEqual(['', 'op-2', 'op-2']);
  });

  it('needs a name and an offset of 0 or more', () => {
    const read = async () => chunks(0, []);
    const owner = { oneofKind: undefined } as const;
    expect(() => new StreamReader(read, owner, ' ', {}, false)).toThrow(/name/);
    expect(() => new StreamReader(read, owner, 'x', { offset: -1 }, false)).toThrow(/offset/);
  });
});
