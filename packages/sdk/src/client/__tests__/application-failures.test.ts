/**
 * An update or an actor operation whose own handler failed rejects with an
 * error of its own, carrying what the handler said and the type of error it
 * threw, as in every Orcher SDK. A refused update is a kind of failed one.
 */

import { Client } from '../client';
import {
  ActorOperationFailedError,
  ExecutionErrorCode,
  UpdateFailedError,
  UpdateRejectedError,
} from '../../index';
import { ErrorCode, refusal } from './support/client-call';

const mockCall = jest.fn();

jest.mock('../../core/native', () => ({
  getNativeModule: jest.fn(() => ({
    clientConnect: jest.fn(async () => ({})),
    clientCall: mockCall,
  })),
  isNativeAvailable: jest.fn(() => true),
}));

async function connected(): Promise<Client> {
  const client = new Client({ serverUrl: 'http://localhost:50051', namespace: 'default' });
  await client.connect();
  return client;
}

async function rejection(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('expected a rejection');
}

describe('application failures', () => {
  beforeEach(() => mockCall.mockReset());

  it('rejects a failed update with its handler message and type', async () => {
    mockCall.mockResolvedValue(
      refusal(ErrorCode.UPDATE_FAILED, 'no stock', { errorType: 'OutOfStock' })
    );
    const handle = (await connected()).getWorkflowHandle('order-7');

    const err = await rejection(handle.update('reserve', 3));

    expect(err).toBeInstanceOf(UpdateFailedError);
    expect(err).not.toBeInstanceOf(UpdateRejectedError);
    expect(err.message).toBe('no stock');
    expect(err.errorType).toBe('OutOfStock');
    expect(err.code).toBe(ExecutionErrorCode.UPDATE_FAILED);
    expect([err.workflowId, err.updateName]).toEqual(['order-7', 'reserve']);
    expect(err.isRetryable()).toBe(false);
  });

  it('rejects a refused update with a kind of failed update', async () => {
    mockCall.mockResolvedValue(refusal(ErrorCode.UPDATE_REJECTED, 'closed'));
    const handle = (await connected()).getWorkflowHandle('order-7');

    const err = await rejection(handle.update('reserve', 3));

    expect(err).toBeInstanceOf(UpdateRejectedError);
    expect(err).toBeInstanceOf(UpdateFailedError);
    expect(err.code).toBe(ExecutionErrorCode.UPDATE_REJECTED);
    expect(err.errorType).toBeUndefined();
  });

  it('rejects a failed actor operation with its handler message and type', async () => {
    mockCall.mockResolvedValue(
      refusal(ErrorCode.ACTOR_OPERATION_FAILED, 'insufficient funds', {
        errorType: 'InsufficientFunds',
      })
    );
    const client = await connected();

    const err = await rejection(client.invokeActor('account', 'acc-1', 'withdraw', 50));

    expect(err).toBeInstanceOf(ActorOperationFailedError);
    expect(err.message).toBe('insufficient funds');
    expect(err.errorType).toBe('InsufficientFunds');
    expect([err.actorName, err.key, err.operation]).toEqual(['account', 'acc-1', 'withdraw']);
    expect(err.code).toBe(ExecutionErrorCode.ACTOR_OPERATION_FAILED);
  });
});
