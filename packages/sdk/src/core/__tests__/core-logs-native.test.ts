/**
 * The core's lines, through the real native binding, in a process of their
 * own: what goes wrong here would end the process, so each case runs in a
 * child and the test reads how it ended.
 */
import { spawnSync } from 'child_process';
import * as path from 'path';

// The binding `npm run build:native` leaves beside the crate.
const binding = path.resolve(__dirname, '../../../native/orcher_core.node');

/** Run `script` in a child Node with `native` bound to the binding. */
function run(script: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(
    process.execPath,
    ['-e', `const native = require(${JSON.stringify(binding)});\n${script}`],
    { encoding: 'utf8', timeout: 30_000 }
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("the core's lines, through the native binding", () => {
  it('reach the function given to forwardCoreLogs', () => {
    const child = run(`
      native.setCoreLogLevel(2);
      native.forwardCoreLogs((level, target, text) => console.log(level, target, text));
      native.logCoreLine(2, 'one line');
      native.logCoreLine(3, 'not at info');
      setTimeout(() => {}, 200);
    `);
    expect(child.status).toBe(0);
    expect(child.stdout.trim()).toBe('2 orcher_sdk_ts one line');
  });

  it('lose only their line when the logger throws, not the process', () => {
    const child = run(`
      native.setCoreLogLevel(2);
      native.forwardCoreLogs(() => { throw new Error('the logger broke'); });
      native.logCoreLine(2, 'a line');
      setTimeout(() => console.log('still running'), 200);
    `);
    expect(child.stderr).not.toContain('the logger broke');
    expect(child.status).toBe(0);
    expect(child.stdout.trim()).toBe('still running');
  });

  it('go back to a thread that still runs once a worker thread that took them ends', () => {
    const child = run(`
      const { Worker } = require('worker_threads');
      native.setCoreLogLevel(2);
      native.forwardCoreLogs((level, target, text) => console.log('main:', text));
      const worker = new Worker(
        'const native = require(' + JSON.stringify(${JSON.stringify(binding)}) + ');' +
          'native.forwardCoreLogs(() => {});',
        { eval: true }
      );
      worker.on('exit', () => {
        native.logCoreLine(2, 'after the worker thread ended');
        setTimeout(() => {}, 200);
      });
    `);
    expect(child.stderr).not.toContain('panicked');
    expect(child.status).toBe(0);
    expect(child.stdout.trim()).toBe('main: after the worker thread ended');
  });
});
