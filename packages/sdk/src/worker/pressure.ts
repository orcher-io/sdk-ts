/**
 * How loaded the worker's event loop is, reported to sdk-core.
 *
 * sdk-core stops claiming new work while the worker is under pressure
 * (`WorkerOptions.pressureLimits`). It samples the process's CPU and memory
 * itself; the event loop's own signal comes from here. Every second the
 * reporter reads how late the loop ran over that second (its 99th
 * percentile, from `perf_hooks.monitorEventLoopDelay`) and hands it to the
 * host. Node does not tell how many callbacks wait to run, so the queue depth
 * is not reported.
 *
 * @module @orcher/sdk/worker/pressure
 * @internal
 */

import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Pressure } from '../core/generated/kernel';
import type { HostPressureLimits, PressureLimits } from '../core/types';
import { durationToMillis } from '../workflow/types';

/** How often the loop is read and reported. sdk-core counts a report for ten seconds. */
export const REPORT_EVERY_MS = 1000;

/** An encoded `Pressure` of `loopDelayMs`. */
export function pressureReport(loopDelayMs: number): Uint8Array {
  const delay = Number.isFinite(loopDelayMs) ? Math.max(0, Math.round(loopDelayMs)) : 0;
  return Pressure.toBinary({ loopDelayMs: delay, queueDepth: 0 });
}

/**
 * Reads the event loop's delay every `everyMs` and hands it to `report`, until
 * the returned function is called. Its timer does not keep the process alive.
 */
export function reportPressure(
  report: (pressure: Uint8Array) => void,
  everyMs: number = REPORT_EVERY_MS,
  onError: (error: unknown) => void = () => {}
): () => void {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const timer = setInterval(() => {
    // Nanoseconds; NaN before the first sample.
    const p99 = delay.percentile(99) / 1e6;
    delay.reset();
    try {
      report(pressureReport(p99));
    } catch (error) {
      onError(error);
    }
  }, everyMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    delay.disable();
  };
}

/** `limits`, or `invalid`'s error for a limit out of range. */
export function checkedPressureLimits(
  limits: PressureLimits | undefined,
  invalid: (message: string) => Error
): PressureLimits | undefined {
  if (limits === undefined) return undefined;
  const { maxLoopDelay, maxMemoryBytes, maxCpu } = limits;
  if (maxLoopDelay !== undefined) {
    const ms = durationToMillis(maxLoopDelay, 'pressureLimits.maxLoopDelay');
    if (!(ms >= 0)) {
      throw invalid(`pressureLimits.maxLoopDelay must not be negative, not ${ms} ms`);
    }
  }
  if (
    maxMemoryBytes !== undefined &&
    !(Number.isSafeInteger(maxMemoryBytes) && maxMemoryBytes >= 0)
  ) {
    throw invalid(
      `pressureLimits.maxMemoryBytes must be a whole number >= 0, not ${maxMemoryBytes}`
    );
  }
  if (maxCpu !== undefined && !(maxCpu > 0 && maxCpu <= 1)) {
    throw invalid(`pressureLimits.maxCpu must be greater than 0 and at most 1, not ${maxCpu}`);
  }
  return { maxLoopDelay, maxMemoryBytes, maxCpu };
}

/** `limits` as the worker host takes them: the loop delay in whole milliseconds. */
export function hostPressureLimits(
  limits: PressureLimits | undefined
): HostPressureLimits | undefined {
  if (limits === undefined) return undefined;
  const { maxLoopDelay, maxMemoryBytes, maxCpu } = limits;
  return {
    maxLoopDelayMs:
      maxLoopDelay === undefined ? undefined : Math.round(maxLoopDelay.toMilliseconds()),
    maxMemoryBytes,
    maxCpu,
  };
}
