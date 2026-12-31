/**
 * A client or worker given no server URL, namespace or API key reads
 * ORCHER_SERVER_URL, ORCHER_NAMESPACE and ORCHER_API_KEY, else the defaults,
 * as every Orcher SDK does. Code wins; an empty value or a blank variable
 * counts as not set.
 */

import { Client } from '../client/client';
import { Worker } from '../worker/worker';

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function withEnv(env: Record<string, string>, run: () => void): void {
  const saved = { ...process.env };
  for (const name of [
    'ORCHER_SERVER_URL',
    'ORCHER_NAMESPACE',
    'ORCHER_API_KEY',
    'ORCHER_MAX_LIVE_RUNS',
  ]) {
    delete process.env[name];
  }
  Object.assign(process.env, env);
  try {
    run();
  } finally {
    process.env = saved;
  }
}

const clientConfig = (client: Client) => (client as any).config;
const workerOf = (options: Record<string, unknown>) =>
  new Worker({ taskQueue: 'q', workflows: [], tasks: [], logger: silent, ...options });
const workerOptions = (worker: Worker) => (worker as any).options;

describe('connection settings from the environment', () => {
  it('fall back to the local engine and the default namespace', () => {
    withEnv({}, () => {
      const config = clientConfig(new Client());
      expect(config.serverUrl).toBe('http://localhost:50051');
      expect(config.namespace).toBe('default');
      expect(config.apiKey).toBeUndefined();
      const options = workerOptions(workerOf({ serverUrl: '', namespace: ' ' }));
      expect(options.serverUrl).toBe('http://localhost:50051');
      expect(options.namespace).toBe('default');
    });
  });

  it('come from the environment when the code gives none, trimmed', () => {
    const env = {
      ORCHER_SERVER_URL: ' http://engine:50051 ',
      ORCHER_NAMESPACE: 'billing',
      ORCHER_API_KEY: 'key-from-env',
    };
    withEnv(env, () => {
      for (const config of [
        clientConfig(new Client({ apiKey: '' })),
        workerOptions(workerOf({})),
      ]) {
        expect(config.serverUrl).toBe('http://engine:50051');
        expect(config.namespace).toBe('billing');
        expect(config.apiKey).toBe('key-from-env');
      }
    });
  });

  it('lose to the code', () => {
    withEnv({ ORCHER_SERVER_URL: 'http://engine:50051', ORCHER_API_KEY: 'key-from-env' }, () => {
      const given = { serverUrl: 'http://code:1', namespace: 'orders', apiKey: 'key-from-code' };
      for (const config of [clientConfig(new Client(given)), workerOptions(workerOf(given))]) {
        expect(config.serverUrl).toBe('http://code:1');
        expect(config.namespace).toBe('orders');
        expect(config.apiKey).toBe('key-from-code');
      }
    });
  });

  it('count a blank variable as unset', () => {
    withEnv({ ORCHER_SERVER_URL: '  ', ORCHER_API_KEY: '' }, () => {
      const config = clientConfig(new Client());
      expect(config.serverUrl).toBe('http://localhost:50051');
      expect(config.apiKey).toBeUndefined();
    });
  });

  it('refuse an ORCHER_MAX_LIVE_RUNS that is not a whole number, unless the code sets it', () => {
    for (const bad of ['-1', '1.5', 'lots']) {
      withEnv({ ORCHER_MAX_LIVE_RUNS: bad }, () => {
        expect(() => workerOf({})).toThrow('ORCHER_MAX_LIVE_RUNS');
        expect(() => workerOf({ maxLiveRuns: 0 })).not.toThrow();
      });
    }
    withEnv({ ORCHER_MAX_LIVE_RUNS: ' 50 ' }, () => {
      expect((workerOf({}) as any).liveRuns?.maxRuns).toBe(50);
    });
  });
});

describe('noApiKey', () => {
  const env = { ORCHER_API_KEY: 'first-engine-key' };

  it('sends no key while ORCHER_API_KEY is set, on every call the worker makes', () => {
    withEnv(env, () => {
      expect(clientConfig(new Client({ noApiKey: true })).apiKey).toBeUndefined();
      const worker = workerOf({ noApiKey: true }) as any;
      expect(worker.options.apiKey).toBeUndefined();
      expect(worker.hostConfig().apiKey).toBeUndefined();
      // The worker's own client must not read the variable in its place.
      expect(clientConfig(new Client(worker.ownClientConfig())).apiKey).toBeUndefined();
      // Without noApiKey the worker and its client carry the variable's key.
      const keyed = workerOf({}) as any;
      expect(clientConfig(new Client(keyed.ownClientConfig())).apiKey).toBe('first-engine-key');
    });
  });

  it('is refused together with a key', () => {
    withEnv(env, () => {
      expect(() => new Client({ apiKey: 'key', noApiKey: true })).toThrow('not both');
      expect(() => workerOf({ apiKey: 'key', noApiKey: true })).toThrow('not both');
    });
  });

  it('on the builder, gives way to a later key but not to a blank one', async () => {
    const { WorkerBuilder } = await import('../worker/worker-builder');
    const built = (builder: any) =>
      workerOptions(new Worker({ ...builder.options, workflows: [], tasks: [], logger: silent }));
    withEnv(env, () => {
      const base = () => new WorkerBuilder().taskQueue('q');
      expect(built(base().noApiKey()).apiKey).toBeUndefined();
      expect(built(base().noApiKey().apiKey(' ')).apiKey).toBeUndefined();
      expect(built(base().noApiKey().apiKey('second')).apiKey).toBe('second');
      expect(built(base().apiKey('second').noApiKey()).apiKey).toBeUndefined();
      expect(built(base()).apiKey).toBe('first-engine-key');
    });
  });
});
