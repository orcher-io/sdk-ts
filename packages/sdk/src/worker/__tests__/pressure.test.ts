/**
 * The event loop's pressure, read and reported to sdk-core, and the limits
 * over which the worker claims no new work.
 */
import { Worker } from '../worker';
import { WorkerError } from '../errors';
import type { Logger, WorkerOptions } from '../types';
import { WorkerBuilder } from '../worker-builder';
import { Pressure } from '../../core/generated/kernel';
import { getNativeModule } from '../../core/native';
import { checkedPressureLimits, pressureReport, reportPressure } from '../pressure';
import { fakeHostNative } from './support/fake-host';
import { Duration } from '../../workflow/types';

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

const invalid = (message: string) => new WorkerError(message);

describe('event loop pressure', () => {
  it('encodes a report of the loop delay, with no queue depth', () => {
    expect(Pressure.fromBinary(pressureReport(250.4))).toEqual({ loopDelayMs: 250, queueDepth: 0 });
    // Before the first sample the delay reads NaN, and a step back reads below 0.
    expect(Pressure.fromBinary(pressureReport(Number.NaN)).loopDelayMs).toBe(0);
    expect(Pressure.fromBinary(pressureReport(-5)).loopDelayMs).toBe(0);
  });

  it('reports every interval until stopped', async () => {
    const reports: Uint8Array[] = [];
    const stop = reportPressure((report) => reports.push(report), 10);
    while (reports.length < 3) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    stop();
    const count = reports.length;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(reports.length).toBe(count);
  });

  it('keeps reporting after a report is refused', async () => {
    const errors: unknown[] = [];
    let calls = 0;
    const stop = reportPressure(
      () => {
        calls++;
        throw new Error('refused');
      },
      10,
      (error) => errors.push(error)
    );
    while (calls < 2) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    stop();
    expect(errors.length).toBeGreaterThanOrEqual(2);
  });

  it('refuses a limit out of range', () => {
    expect(() =>
      checkedPressureLimits({ maxLoopDelay: Duration.fromMilliseconds(-1) }, invalid)
    ).toThrow(WorkerError);
    expect(() =>
      checkedPressureLimits({ maxLoopDelay: 200 as unknown as Duration }, invalid)
    ).toThrow(/maxLoopDelay takes a Duration/);
    expect(() => checkedPressureLimits({ maxMemoryBytes: 1.5 }, invalid)).toThrow(WorkerError);
    expect(() => checkedPressureLimits({ maxCpu: 0 }, invalid)).toThrow(WorkerError);
    expect(() => checkedPressureLimits({ maxCpu: 2 }, invalid)).toThrow(WorkerError);
    expect(checkedPressureLimits({ maxCpu: 0.5 }, invalid)).toEqual({ maxCpu: 0.5 });
    expect(checkedPressureLimits(undefined, invalid)).toBeUndefined();
  });

  it('gives the worker host the limits, and none when none is set', async () => {
    for (const [pressureLimits, expected] of [
      [undefined, undefined],
      [
        { maxLoopDelay: Duration.fromMilliseconds(200), maxMemoryBytes: 1_000_000, maxCpu: 0.75 },
        { maxLoopDelayMs: 200, maxMemoryBytes: 1_000_000, maxCpu: 0.75 },
      ],
    ] as const) {
      const native = fakeHostNative();
      (getNativeModule as jest.Mock).mockReturnValue(native);
      const worker = workerWith({ pressureLimits });
      await worker.run();
      await worker.shutdown();
      const host = JSON.parse(native.hostStart.mock.calls[0]![0]) as Record<string, unknown>;
      expect(host['pressureLimits']).toEqual(expected);
    }
  });

  it('reports the loop to the host only with a loop delay limit', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      for (const [pressureLimits, reports] of [
        [{ maxCpu: 0.9 }, false],
        [{ maxLoopDelay: Duration.fromMilliseconds(500) }, true],
      ] as const) {
        const native = fakeHostNative();
        (getNativeModule as jest.Mock).mockReturnValue(native);
        const worker = workerWith({ pressureLimits });
        await worker.run();
        jest.advanceTimersByTime(3_000);
        await worker.shutdown();
        const calls = native.hostReportPressure.mock.calls.length;
        expect(calls > 0).toBe(reports);
        // Stopped with the worker.
        jest.advanceTimersByTime(3_000);
        expect(native.hostReportPressure.mock.calls.length).toBe(calls);
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it('is set through the builder', () => {
    const builder = new WorkerBuilder().pressureLimits({
      maxLoopDelay: Duration.fromMilliseconds(100),
    });
    expect((builder as unknown as { options: WorkerOptions }).options.pressureLimits).toEqual({
      maxLoopDelay: Duration.fromMilliseconds(100),
    });
  });
});
