/**
 * Replaying exported runs against workflow code, as a test would before a
 * deploy.
 *
 * The fixture is a real run exported with `orcher workflow export` from an
 * engine: a `checkout` that charged, then started a one-hour timer, recorded
 * by a Rust worker under the kernel's step ids. The kernel's ids are the same
 * in every language, so TypeScript code replays it as well as the code that
 * ran it.
 */
import { describe, it, expect } from '@jest/globals';
import { cpSync, existsSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { getNativeModule } from '../../core/native';
import { task } from '../../functional/task';
import { workflow } from '../../functional/workflow';
import { Duration } from '../../index';
import { replayHistories, ReplayOutcome } from '../replay';

const HISTORIES = join(__dirname, 'fixtures', 'replay');

// The binding `npm run build` leaves beside the sources, which a test run
// from them would not otherwise find.
const LOCAL_BINDING = join(__dirname, '..', '..', '..', 'native', 'orcher_core.node');
if (!process.env.ORCHER_NATIVE_MODULE && existsSync(LOCAL_BINDING)) {
  process.env.ORCHER_NATIVE_MODULE = LOCAL_BINDING;
}

function replayAvailable(): boolean {
  try {
    return typeof (getNativeModule() as any).kernelCheck === 'function';
  } catch {
    return false;
  }
}
const describeIfReplay = replayAvailable() ? describe : describe.skip;

const charge = task({ name: 'charge', execute: async (_ctx: any, n: number) => `charged ${n}` });
const validate = task({ name: 'validate', execute: async (_ctx: any, n: number) => `valid ${n}` });

const checkout = workflow({
  name: 'replay-test-checkout',
  run: async (ctx: any, input: { n: number }) => {
    const charged = await ctx.executeTask(charge, input.n);
    await ctx.sleep(Duration.fromHours(1));
    return charged;
  },
});

const checkoutValidatingFirst = workflow({
  name: 'replay-test-checkout-validating-first',
  run: async (ctx: any, input: { n: number }) => {
    await ctx.executeTask(validate, input.n);
    const charged = await ctx.executeTask(charge, input.n);
    await ctx.sleep(Duration.fromHours(1));
    return charged;
  },
});

describeIfReplay('replayHistories', () => {
  it('replays an exported run against the code that ran it', async () => {
    const report = await replayHistories(HISTORIES, { workflows: { checkout } });

    report.assertReplays();
    expect(report.runs.map((r) => [r.workflowId, r.runId, r.workflowType])).toEqual([
      ['order-1001', 'run-1', 'checkout'],
    ]);
  });

  it('reports a task added before a recorded one', async () => {
    const report = await replayHistories(HISTORIES, {
      workflows: { checkout: checkoutValidatingFirst },
    });

    expect(report.ok).toBe(false);
    expect(report.failures).toHaveLength(1);
    const failed = report.failures[0]!;
    expect(failed.outcome).toBe(ReplayOutcome.Diverged);
    expect(failed.problems.some((p) => p.includes('"charge"') && p.includes('"validate"'))).toBe(
      true
    );
    expect(() => report.assertReplays()).toThrow('1 runs replayed, 1 did not replay');
  });

  it('fails a run whose workflow is not registered', async () => {
    const report = await replayHistories(HISTORIES, { workflows: {} });

    expect(report.failures.map((r) => r.outcome)).toEqual([ReplayOutcome.NotRegistered]);
    expect(report.toString()).toContain('no workflow of this type is registered');
  });

  it('does not pass an empty directory silently', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'replay-empty-'));
    const report = await replayHistories(empty, { workflows: { checkout } });

    expect(() => report.assertReplays()).toThrow('no recorded runs to replay');
  });

  it('refuses a directory that does not exist', async () => {
    await expect(replayHistories(join(tmpdir(), 'replay-nowhere-xyz'))).rejects.toThrow(
      'no recorded runs directory'
    );
  });

  it('reports a file that is not a recording', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'replay-garbage-'));
    cpSync(HISTORIES, dir, { recursive: true });
    writeFileSync(join(dir, 'order-1001', 'run-1', '1-activation.pb'), Buffer.from([0xff, 0xff]));

    const report = await replayHistories(dir, { workflows: { checkout } });

    expect(report.failures.map((r) => r.outcome)).toEqual([ReplayOutcome.Unreadable]);
  });
});
