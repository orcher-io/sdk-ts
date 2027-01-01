/**
 * A task reads its rate limit from its context and records what it used; a
 * provider's refusal, thrown as a RateLimitedError, reaches the engine with the
 * wait the provider asked for.
 */

import { Worker } from '../worker';
import { getNativeModule } from '../../core/native';
import { HeartbeatAnswer, TaskAssignment, TaskOutcome } from '../../core/generated/host';
import { RateLimitedError } from '../../errors';
import type { Logger } from '../types';
import type { TaskContext } from '../../task/context';
import { Duration } from '../../workflow/types';

// A worker connects to nothing until run(), which none of these call.
jest.mock('../../core/native', () => ({
  getNativeModule: jest.fn(() => ({})),
  isNativeAvailable: jest.fn(() => true),
}));

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

function handedOver(taskType: string, rateLimit?: { key: string; cost: string }): Uint8Array {
  return TaskAssignment.toBinary(
    TaskAssignment.create({
      token: new TextEncoder().encode('token'),
      taskId: `${taskType}_0`,
      taskType,
      run: { workflowId: 'chat-1', runId: 'run-1', workflowType: 'support', taskQueue: 'q' },
      input: [{ data: new TextEncoder().encode('null'), metadata: {} }],
      attempt: 1,
      rateLimit,
    })
  );
}

async function outcomeOf(
  task: (ctx: TaskContext) => Promise<unknown>,
  name: string,
  rateLimit?: { key: string; cost: string }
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
  await (worker as any).handleTask({}, handedOver(name, rateLimit));
  expect(outcomes).toHaveLength(1);
  return outcomes[0]!;
}

describe('a task under a rate limit', () => {
  it('reads its limit and reports what it used', async () => {
    let seen: unknown;
    const outcome = await outcomeOf(
      async (ctx) => {
        seen = ctx.rateLimit();
        ctx.recordRateLimitUse(830);
        return 'answer';
      },
      'askModel',
      { key: 'openai', cost: '1200' }
    );
    expect(seen).toEqual({ key: 'openai', cost: 1200 });
    expect(outcome.result.oneofKind).toBe('value');
    expect(outcome.rateLimitUsedCost).toBe('830');
    expect(outcome.rateLimitedFor).toBeUndefined();
  });

  it("reports a provider's refusal with its wait", async () => {
    const outcome = await outcomeOf(
      async () => {
        throw new RateLimitedError(Duration.fromMilliseconds(20_000), '429 Too Many Requests');
      },
      'refused',
      { key: 'openai', cost: '1200' }
    );
    expect(outcome.result.oneofKind).toBe('failure');
    const failure = outcome.result.oneofKind === 'failure' ? outcome.result.failure : undefined;
    expect(failure?.errorType).toBe('RateLimited');
    expect(failure?.nonRetryable).toBe(false);
    expect(outcome.rateLimitedFor).toEqual({ seconds: '20', nanos: 0 });
    expect(outcome.rateLimitUsedCost).toBe('0');
  });

  it('has no limit, and records nothing, without one', async () => {
    let seen: unknown = 'unset';
    const outcome = await outcomeOf(async (ctx) => {
      seen = ctx.rateLimit();
      return null;
    }, 'plain');
    expect(seen).toBeUndefined();
    expect(outcome.rateLimitUsedCost).toBe('0');
  });
});
