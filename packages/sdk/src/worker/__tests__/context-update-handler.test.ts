/**
 * An update handler registered on the workflow's context with
 * `ctx.registerUpdateHandler` answers a client's update, as one registered
 * with `@Update()` does, and as in every other SDK.
 */

import { Worker } from '../worker';
import type { Logger } from '../types';
import { WorkflowContext } from '../../workflow/context';

jest.mock('../../core/native', () => ({
  getNativeModule: jest.fn(),
  isNativeAvailable: jest.fn(() => true),
}));

const silent: Logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

const execution = {
  workflowId: 'wf',
  runId: 'run',
  workflowType: 'T',
  attempt: 1,
  namespace: 'default',
  taskQueue: 'q',
};

function worker(): Worker {
  return new Worker({
    serverUrl: 'http://localhost:50051',
    namespace: 'default',
    taskQueue: 'q',
    logger: silent,
    workflows: [Object.defineProperty(async () => null, 'name', { value: 'wf' })],
  });
}

const encoded = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe('ctx.registerUpdateHandler', () => {
  it('answers an update with what the handler returns', async () => {
    const ctx = new WorkflowContext(execution as any, false, 0);
    const items: string[] = [];
    ctx.registerUpdateHandler('addItem', async (item: string) => {
      items.push(item);
      return items.length;
    });

    const [answer] = await (worker() as any).answerUpdates(
      [{ updateId: 'u-1', updateType: 'addItem', args: encoded('book') }],
      ctx
    );

    expect(items).toEqual(['book']);
    expect(answer.update_id).toBe('u-1');
    const output = answer.result.Completed.output;
    expect(JSON.parse(new TextDecoder().decode(Uint8Array.from(output.data)))).toBe(1);
  });

  it('reports a handler that throws as failed', async () => {
    const ctx = new WorkflowContext(execution as any, false, 0);
    ctx.registerUpdateHandler('fail', () => {
      throw new Error('no');
    });

    const [answer] = await (worker() as any).answerUpdates(
      [{ updateId: 'u-2', updateType: 'fail', args: new Uint8Array() }],
      ctx
    );
    expect(answer.result).toEqual({ Failed: { message: 'no', errorType: 'Error' } });
  });

  it('tells the caller the type of error a handler threw', async () => {
    class OutOfStock extends Error {
      override name = 'OutOfStock';
    }
    const ctx = new WorkflowContext(execution as any, false, 0);
    ctx.registerUpdateHandler('reserve', () => {
      throw new OutOfStock('no stock left');
    });

    const [answer] = await (worker() as any).answerUpdates(
      [{ updateId: 'u-4', updateType: 'reserve', args: new Uint8Array() }],
      ctx
    );
    expect(answer.result).toEqual({
      Failed: { message: 'no stock left', errorType: 'OutOfStock' },
    });
  });

  it('rejects an update nothing handles', async () => {
    const ctx = new WorkflowContext(execution as any, false, 0);
    const [answer] = await (worker() as any).answerUpdates(
      [{ updateId: 'u-3', updateType: 'missing', args: new Uint8Array() }],
      ctx
    );
    expect(answer.result.Rejected.message).toContain("'missing'");
  });

  it('refuses a handler that is not a function', () => {
    const ctx = new WorkflowContext(execution as any, false, 0);
    expect(() => ctx.registerUpdateHandler('x', 5 as any)).toThrow(TypeError);
  });
});
