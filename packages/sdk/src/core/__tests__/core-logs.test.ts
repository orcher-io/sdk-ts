/**
 * The core's log lines go to the logger of the worker running last, or to
 * the console, warnings and errors only unless ORCHER_DEBUG is set.
 */

const native = {
  version: () => 'test',
  setCoreLogLevel: jest.fn(),
  forwardCoreLogs: jest.fn(),
};

jest.mock('../native', () => ({
  getNativeModule: jest.fn(() => native),
}));

import { forwardCoreLogs, writeCoreLog } from '../core-logs';

function logger() {
  return { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
}

describe('core log lines', () => {
  it('asks the core for warnings and up, once, and writes to the latest worker', () => {
    delete process.env['ORCHER_DEBUG'];
    const first = logger();
    const second = logger();
    const stopFirst = forwardCoreLogs(first);
    const stopSecond = forwardCoreLogs(second);

    expect(native.setCoreLogLevel).toHaveBeenCalledTimes(1);
    expect(native.setCoreLogLevel).toHaveBeenCalledWith(2);
    expect(native.forwardCoreLogs).toHaveBeenCalledTimes(1);
    expect(native.forwardCoreLogs).toHaveBeenCalledWith(writeCoreLog);

    writeCoreLog(2, 'orcher_sdk_core::worker', 'a task attempt failed attempt=3');
    expect(second.warn).toHaveBeenCalledWith('a task attempt failed attempt=3', {
      target: 'orcher_sdk_core::worker',
    });
    expect(first.warn).not.toHaveBeenCalled();

    stopSecond();
    writeCoreLog(1, 'orcher_sdk_host::session', 'the stream failed');
    expect(first.error).toHaveBeenCalledWith('the stream failed', {
      target: 'orcher_sdk_host::session',
    });

    stopFirst();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    writeCoreLog(2, 'orcher_sdk_core::client', 'no worker runs');
    expect(warn).toHaveBeenCalledWith('no worker runs', { target: 'orcher_sdk_core::client' });
    warn.mockRestore();
  });

  it('writes line breaks in a line as escapes, so a line cannot start another', () => {
    const l = logger();
    const stop = forwardCoreLogs(l);
    writeCoreLog(2, 't', 'a task attempt failed error=no\nERROR forged');
    expect(l.warn).toHaveBeenCalledWith('a task attempt failed error=no\\nERROR forged', {
      target: 't',
    });
    stop();
  });

  it('writes each level to the logger method of the same name', () => {
    const l = logger();
    const stop = forwardCoreLogs(l);
    writeCoreLog(3, 't', 'info line');
    writeCoreLog(4, 't', 'debug line');
    writeCoreLog(5, 't', 'trace line');
    expect(l.info).toHaveBeenCalledWith('info line', { target: 't' });
    expect(l.debug).toHaveBeenCalledWith('debug line', { target: 't' });
    expect(l.debug).toHaveBeenCalledWith('trace line', { target: 't' });
    stop();
  });

  it('writes to stderr, never stdout, when no worker runs, whatever the level', () => {
    const stdout = [
      jest.spyOn(console, 'log'),
      jest.spyOn(console, 'info'),
      jest.spyOn(console, 'debug'),
    ];
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    for (const spy of stdout) spy.mockImplementation(() => {});
    writeCoreLog(1, 't', 'error line');
    writeCoreLog(2, 't', 'warn line');
    writeCoreLog(3, 't', 'info line');
    writeCoreLog(4, 't', 'debug line');
    for (const spy of stdout) expect(spy).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('warn line', { target: 't' });
    expect(error.mock.calls.map((call) => call[0])).toEqual([
      'error line',
      'info line',
      'debug line',
    ]);
    for (const spy of [...stdout, error, warn]) spy.mockRestore();
  });
});
