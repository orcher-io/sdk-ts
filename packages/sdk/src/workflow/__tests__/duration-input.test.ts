/**
 * Every duration the SDK takes is a `Duration`, as in Go, Java and Rust. A
 * bare number has no unit: `30` was 30 milliseconds on `task({ timeout })`
 * and could be read as 30 seconds anywhere else. These lock that a number is
 * refused, loudly, wherever JavaScript can still pass one.
 */

import { Duration, durationToMillis, checkDurations } from '../types';
import { task } from '../../functional/task';
import { Task } from '../../di/decorators/task';
import { WorkerBuilder } from '../../worker/worker-builder';
import { RateLimitedError } from '../../errors';

const bare = (value: unknown) => value as Duration;

describe('durationToMillis', () => {
  it('converts a Duration to milliseconds', () => {
    expect(durationToMillis(Duration.fromSeconds(90))).toBe(90_000);
    expect(durationToMillis(Duration.fromMilliseconds(1_500))).toBe(1_500);
    expect(durationToMillis(Duration.fromMinutes(2))).toBe(120_000);
    expect(durationToMillis(Duration.fromMilliseconds(250))).toBe(250);
  });

  it.each([90_000, '90s', null, {}])('refuses %p, naming the option and Duration', (value) => {
    expect(() => durationToMillis(bare(value), 'timeout')).toThrow(
      /timeout takes a Duration, such as Duration\.fromSeconds\(30\)/
    );
  });

  it('points a string at Duration.from', () => {
    expect(() => durationToMillis(bare('5m'), 'timeout')).toThrow(/Duration\.from\("5m"\)/);
  });
});

describe('a number where a duration is declared', () => {
  it('is refused by checkDurations, naming the option', () => {
    expect(() => checkDurations({ heartbeatTimeout: bare(30) })).toThrow(/heartbeatTimeout/);
    expect(() => checkDurations({ timeout: undefined })).not.toThrow();
  });

  it('is refused by task() where the task is declared', () => {
    expect(() =>
      task({ name: 'duration-refused', timeout: bare(30_000), execute: async () => null })
    ).toThrow(/timeout takes a Duration/);
  });

  it('is refused by @Task() where the decorator is written', () => {
    expect(() => Task({ heartbeatTimeout: bare(10_000) })).toThrow(
      /heartbeatTimeout takes a Duration/
    );
  });

  it('is refused by the worker builder where it is set', () => {
    expect(() => new WorkerBuilder().shutdownGraceTime(bare(30_000))).toThrow(
      /shutdownGraceTime takes a Duration/
    );
  });

  it('is refused by RateLimitedError', () => {
    expect(() => new RateLimitedError(bare(1_000))).toThrow(/retryAfter takes a Duration/);
    expect(new RateLimitedError(Duration.fromSeconds(2)).retryAfter).toEqual(
      Duration.fromSeconds(2)
    );
  });
});

describe('stream reads', () => {
  it('refuse a number for how long a read waits', () => {
    const { WorkflowHandle } = require('../../client/workflow-handle');
    expect(() =>
      new WorkflowHandle({} as any, 'chat-1').stream('tokens', { wait: 5000 as any })
    ).toThrow('wait takes a Duration');
  });
});
