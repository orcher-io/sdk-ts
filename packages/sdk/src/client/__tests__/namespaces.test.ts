/**
 * The client manages namespaces with the same six calls as the other SDKs,
 * and a result wait takes a duration.
 */

import { Client } from '../client';
import { Duration } from '../../workflow/types';
import { Namespace } from '../../core/generated/client';

import { answer, sentCall } from './support/client-call';

const mockCall = jest.fn(async (_client: unknown, _call: Uint8Array) =>
  answer({ oneofKind: 'done', done: {} })
);

jest.mock('../../core/native', () => ({
  getNativeModule: jest.fn(() => ({
    clientConnect: jest.fn(async () => ({})),
    clientCall: mockCall,
  })),
  isNativeAvailable: jest.fn(() => true),
}));

function orders(name = 'orders'): Namespace {
  return Namespace.create({
    name,
    status: 'active',
    description: 'd',
    ownerEmail: 'o',
    retentionPeriodDays: 7,
    createdAt: { seconds: '1700000000', nanos: 500_000_000 },
  });
}

function sent(index = 0) {
  return sentCall(mockCall.mock.calls[index]![1]).call;
}

async function connectedClient(): Promise<Client> {
  const client = new Client({ serverUrl: 'http://localhost:50051', namespace: 'default' });
  await client.connect();
  return client;
}

describe('namespace calls', () => {
  beforeEach(() => mockCall.mockClear());

  it('creates a namespace and reads it back', async () => {
    mockCall.mockResolvedValueOnce(answer({ oneofKind: 'namespace', namespace: orders() }));
    const client = await connectedClient();

    const created = await client.createNamespace('orders', 7, { description: 'd' });

    expect(created).toEqual({
      name: 'orders',
      status: 'active',
      description: 'd',
      ownerEmail: 'o',
      retentionDays: 7,
      createdAt: new Date(1_700_000_000_500),
      updatedAt: undefined,
    });
    expect(sent()).toMatchObject({
      oneofKind: 'createNamespace',
      createNamespace: { name: 'orders', retentionDays: 7, description: 'd' },
    });
  });

  it('gets and lists namespaces', async () => {
    mockCall
      .mockResolvedValueOnce(answer({ oneofKind: 'namespace', namespace: orders() }))
      .mockResolvedValueOnce(
        answer({
          oneofKind: 'namespaces',
          namespaces: { namespaces: [orders(), orders('b')], total: '2' },
        })
      );
    const client = await connectedClient();

    expect((await client.getNamespace('orders')).name).toBe('orders');
    expect((await client.listNamespaces()).map((n) => n.name)).toEqual(['orders', 'b']);
    expect(sent(0)).toMatchObject({ oneofKind: 'getNamespace', getNamespace: { name: 'orders' } });
    expect(sent(1)).toMatchObject({
      oneofKind: 'listNamespaces',
      listNamespaces: { pageSize: 100, pageOffset: 0 },
    });
  });

  it('updates, deprecates and deletes a namespace', async () => {
    mockCall.mockResolvedValueOnce(answer({ oneofKind: 'namespace', namespace: orders() }));
    const client = await connectedClient();

    await client.updateNamespace('orders', { description: 'new' });
    await client.deprecateNamespace('orders');
    await client.deleteNamespace('orders');

    expect(sent(0)).toMatchObject({
      oneofKind: 'updateNamespace',
      updateNamespace: { name: 'orders', description: 'new' },
    });
    expect((sent(0) as any).updateNamespace.retentionDays).toBeUndefined();
    expect(sent(1)).toMatchObject({ oneofKind: 'deprecateNamespace' });
    expect(sent(2)).toMatchObject({ oneofKind: 'deleteNamespace' });
  });

  it('follows the engine retention period with 0', async () => {
    mockCall
      .mockResolvedValueOnce(answer({ oneofKind: 'namespace', namespace: orders() }))
      .mockResolvedValueOnce(answer({ oneofKind: 'namespace', namespace: orders() }));
    const client = await connectedClient();

    await client.createNamespace('orders');
    await client.updateNamespace('orders', { retentionDays: 0 });

    expect((sent(0) as any).createNamespace.retentionDays).toBeUndefined();
    expect((sent(1) as any).updateNamespace.retentionDays).toBe(0);
  });

  it('refuses a negative retention', async () => {
    const client = await connectedClient();
    await expect(client.createNamespace('orders', -1)).rejects.toThrow('retentionDays');
    await expect(client.updateNamespace('orders', { retentionDays: -1 })).rejects.toThrow(
      'retentionDays'
    );
  });
});

describe('actor()', () => {
  it('is the name actorRef had', async () => {
    const client = await connectedClient();
    class Cart {}
    expect(typeof client.actor(Cart, 'k')).toBe(typeof client.actorRef(Cart, 'k'));
  });
});

describe('resultWithTimeout', () => {
  it('takes a Duration', async () => {
    mockCall.mockReset();
    mockCall.mockImplementation(() => new Promise(() => undefined));
    const client = await connectedClient();
    const waited = client
      .getWorkflowHandle('order-1')
      .resultWithTimeout(Duration.fromMilliseconds(20));
    await expect(waited).rejects.toThrow('Timed out after 20ms');
  });
});
