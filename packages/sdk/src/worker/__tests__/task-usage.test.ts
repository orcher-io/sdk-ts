/**
 * What a task attempt used of a model, and the headers a call sends.
 *
 * `ctx.recordUsage(input, output)` records one model call's tokens, with why
 * it stopped and what it cost chained on. Calls add up, and the sum reaches
 * the engine with the attempt's outcome, whatever its result.
 * `ctx.executeTask(...).header(name, value)` sends a JSON header with the
 * task, such as `orcher.llm`.
 */

import 'reflect-metadata';
import { Worker } from '../worker';
import { getNativeModule } from '../../core/native';
import { HeartbeatAnswer, TaskAssignment, TaskOutcome } from '../../core/generated/host';
import type { Logger } from '../types';
import type { TaskContext } from '../../task/context';
import { micros, newTaskUsage, UsageRecord } from '../../task/usage';
import { Tasks } from '../../di/decorators/tasks';
import { createTaskRefs } from '../../di/types';
import { Task } from '../../di/decorators/task';
import { FakeEngine, runner } from './support/fake-engine';

// A worker connects to nothing until run(), which none of these call.
jest.mock('../../core/native', () => ({
  getNativeModule: jest.fn(() => ({})),
  isNativeAvailable: jest.fn(() => true),
}));

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

async function outcomeOf(
  task: (ctx: TaskContext) => Promise<unknown>,
  name: string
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
  });
  const assignment = TaskAssignment.toBinary(
    TaskAssignment.create({
      token: new TextEncoder().encode('token'),
      taskId: `${name}_0`,
      taskType: name,
      run: { workflowId: 'chat-1', runId: 'run-1', workflowType: 'support', taskQueue: 'q' },
      input: [{ data: new TextEncoder().encode('null'), metadata: {} }],
      attempt: 1,
    })
  );
  await (worker as any).handleTask({}, assignment);
  expect(outcomes).toHaveLength(1);
  return outcomes[0]!;
}

describe("a task's usage", () => {
  it("adds up an agent loop's calls on its outcome", async () => {
    const outcome = await outcomeOf(async (ctx) => {
      ctx.recordUsage(1000, 120).finishReason('tool_calls').cost(0.0041, 'USD');
      ctx.recordUsage(1300, 250).finishReason('stop').cost('0.0059', 'USD');
      return 'answer';
    }, 'agentLoop');
    expect(outcome.result.oneofKind).toBe('value');
    expect(outcome.usage).toMatchObject({
      inputTokens: '2300',
      outputTokens: '370',
      finishReason: 'stop',
      costMicros: '10000',
      currency: 'USD',
      costMicroUsd: '0',
    });
  });

  it('still reaches the engine when the attempt fails', async () => {
    const outcome = await outcomeOf(async (ctx) => {
      ctx.recordUsage(500, 0).finishReason('length');
      throw new Error('the reply did not parse');
    }, 'thenFails');
    expect(outcome.result.oneofKind).toBe('failure');
    expect(outcome.usage).toMatchObject({ inputTokens: '500', finishReason: 'length' });
  });

  it('is not sent when nothing was recorded', async () => {
    const outcome = await outcomeOf(async () => 'answer', 'recordsNothing');
    expect(outcome.usage).toBeUndefined();
  });

  it('keeps a cost exact to a millionth', () => {
    for (const [amount, expected] of [
      [0.0041, 4_100n],
      [2, 2_000_000n],
      [1e-7, 0n],
      [1.5e-6, 2n],
      ['1.2345675', 1_234_568n],
      ['1.2345665', 1_234_566n],
    ] as const) {
      expect(micros(amount)).toBe(expected);
    }
    for (const amount of [-1, NaN, Infinity, 'abc']) {
      expect(micros(amount)).toBeUndefined();
    }
  });

  it('refuses a bad currency, a second currency, and a long finish reason', () => {
    const record = new UsageRecord(newTaskUsage()).cost(1, 'USD');
    expect(() => record.cost(1, 'EUR')).toThrow(/same currency/);
    expect(() => record.cost(1, 'usd')).toThrow(/ISO 4217/);
    expect(() => record.cost(-1, 'USD')).toThrow(/0 or more/);
    expect(() => record.finishReason('x'.repeat(129))).toThrow(/128 bytes/);
  });
});

@Tasks()
class ModelTasks {
  @Task()
  async askModel(_ctx: unknown) {
    return '';
  }
}

const tasks = createTaskRefs(ModelTasks);

describe("a task call's headers", () => {
  it('reach the kernel as JSON, a later one of the same name replacing an earlier one', async () => {
    const llm = { kind: 'llm', provider: 'openai', model: 'gpt-4o' };
    const commands = await runner(async (ctx) =>
      ctx
        .executeTask(tasks.askModel, null)
        .header('orcher.llm', { kind: 'draft' })
        .header('orcher.llm', llm)
    )(new FakeEngine());
    const runTask = commands.find((c) => c.what.oneofKind === 'runTask')!.what as any;
    const headers = runTask.runTask.headers;
    expect(Object.keys(headers)).toEqual(['orcher.llm']);
    expect(JSON.parse(new TextDecoder().decode(headers['orcher.llm'].data))).toEqual(llm);
    expect(new TextDecoder().decode(headers['orcher.llm'].metadata.encoding)).toBe('json');
  });

  it('throw where a value is not JSON, and send no task for it', async () => {
    let refused: unknown;
    const commands = await runner(async (ctx) => {
      try {
        await ctx.executeTask(tasks.askModel, null).header('x', 1n);
      } catch (error) {
        refused = error;
      }
    })(new FakeEngine());
    expect(String(refused)).toMatch(/not JSON/);
    expect(commands.filter((c) => c.what.oneofKind === 'runTask')).toEqual([]);
  });
});
