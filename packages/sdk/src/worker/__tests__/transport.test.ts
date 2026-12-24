/**
 * How the worker takes work from the engine: polling by default, or the
 * worker stream.
 */
import { Worker } from '../worker';
import { WorkerError } from '../errors';
import type { Logger, WorkerOptions } from '../types';
import type { Transport } from '../../core/types';
import { WorkerBuilder } from '../worker-builder';
import { getNativeModule } from '../../core/native';
import { fakeHostNative } from './support/fake-host';

jest.mock('../../core/native', () => ({
  getNativeModule: jest.fn(),
  isNativeAvailable: jest.fn(() => true),
}));

const quiet: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function workerWith(options: Partial<WorkerOptions>): Worker {
  return new Worker({
    serverUrl: 'http://localhost:50051',
    namespace: 'default',
    taskQueue: 'q',
    logger: quiet,
    workflows: [Object.defineProperty(async () => null, 'name', { value: 'wf' })],
    ...options,
  });
}

describe('worker transport', () => {
  it('gives the worker host the transport, and none when none is set', async () => {
    for (const transport of [undefined, 'poll', 'stream'] as const) {
      const native = fakeHostNative();
      (getNativeModule as jest.Mock).mockReturnValue(native);
      const worker = workerWith({ transport });
      await worker.run();
      await worker.shutdown();
      const host = JSON.parse(native.hostStart.mock.calls[0]![0]) as Record<string, unknown>;
      expect(host['transport']).toEqual(transport);
    }
  });

  it('refuses a transport it does not know', () => {
    expect(() => workerWith({ transport: 'grpc' as Transport })).toThrow(WorkerError);
  });

  it('is chained on the builder', () => {
    const builder = new WorkerBuilder().transport('stream');
    expect((builder as unknown as { options: WorkerOptions }).options.transport).toBe('stream');
  });
});
