/**
 * `handle.update(name, args, { updateId })` sends the update under the id the
 * caller names, and a plain `update()` leaves the choice to the SDK.
 */

import { Client } from '../client';
import { ClientError } from '../../core/errors';

import { answer, sentCall } from './support/client-call';

const mockCall = jest.fn(async (_client: unknown, _call: Uint8Array) =>
  answer({ oneofKind: 'value', value: new TextEncoder().encode('3') })
);

jest.mock('../../core/native', () => ({
  getNativeModule: jest.fn(() => ({
    clientConnect: jest.fn(async () => ({})),
    clientCall: mockCall,
  })),
  isNativeAvailable: jest.fn(() => true),
}));

/** The update the one call sent. */
function sentUpdate() {
  const [, bytes] = mockCall.mock.calls[0]!;
  const call = sentCall(bytes).call;
  if (call.oneofKind !== 'update') {
    throw new Error(`expected an update, got ${call.oneofKind}`);
  }
  return call.update;
}

async function handle() {
  const client = new Client({ serverUrl: 'http://localhost:50051', namespace: 'default' });
  await client.connect();
  return client.getWorkflowHandle('cart-9');
}

describe('WorkflowHandle.update', () => {
  beforeEach(() => mockCall.mockClear());

  it('sends the update under the id the caller names', async () => {
    const total = await (
      await handle()
    ).update<number>('addItem', { sku: 'A-1' }, { updateId: 'request-5f2c' });

    expect(total).toBe(3);
    expect(sentUpdate().updateId).toBe('request-5f2c');
    expect(sentUpdate().updateName).toBe('addItem');
  });

  it('leaves the id to the SDK without one', async () => {
    await (await handle()).update('addItem', 1);

    expect(sentUpdate().updateId).toBe('');
  });

  it('refuses an empty id before sending anything', async () => {
    const refused = (await handle()).update('addItem', 1, { updateId: '' });

    await expect(refused).rejects.toBeInstanceOf(ClientError);
    await expect(refused).rejects.toThrow(/updateId must be a string that is not empty/);
    expect(mockCall).not.toHaveBeenCalled();
  });
});
