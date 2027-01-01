/**
 * The core's log lines, written to the worker's logger.
 *
 * The native core (the worker host and the SDK core) logs in Rust. Its lines
 * are written to the logger of the worker running last, or to stderr
 * when none runs, as Go's, Java's and Python's workers do: warnings and
 * errors only, and debug lines too with `ORCHER_DEBUG` set. With `RUST_LOG`
 * set, the lines it selects are also written to stderr by the core itself,
 * for debugging the native side.
 *
 * @module @orcher/sdk/core/core-logs
 * @internal
 */

import { getNativeModule } from './native';
import { logText } from './log-text';

/** Where a core line is written: the worker's `Logger`. */
export interface CoreLogger {
  debug(message: string, ...args: any[]): void;
  info(message: string, ...args: any[]): void;
  warn(message: string, ...args: any[]): void;
  error(message: string, ...args: any[]): void;
}

/** The core's levels, as it numbers them. */
const ERROR = 1;
const WARN = 2;
const INFO = 3;
const DEBUG = 4;

/** The loggers of the workers that run, the latest last. */
const loggers: CoreLogger[] = [];

let forwarding = false;

/**
 * The console, when no worker runs: every line on stderr, as the native side
 * writes them. A one-shot program's stdout holds only what it prints itself,
 * for scripts that read it.
 */
const toStderr: CoreLogger = {
  debug: (message, ...args) => console.error(message, ...args),
  info: (message, ...args) => console.error(message, ...args),
  warn: (message, ...args) => console.warn(message, ...args),
  error: (message, ...args) => console.error(message, ...args),
};

function current(): CoreLogger {
  return loggers[loggers.length - 1] ?? toStderr;
}

/** Write one of the core's lines. */
export function writeCoreLog(level: number, target: string, raw: string): void {
  const logger = current();
  // A line can hold a program's error text or an id, written as it is.
  const text = logText(raw);
  const fields = { target };
  if (level <= ERROR) {
    logger.error(text, fields);
  } else if (level === WARN) {
    logger.warn(text, fields);
  } else if (level === INFO) {
    logger.info(text, fields);
  } else {
    logger.debug(text, fields);
  }
}

/**
 * Have the core's lines written from now on, to `logger` while it is the
 * latest given. Returns what to call once it is no longer to get them.
 */
export function forwardCoreLogs(logger?: CoreLogger): () => void {
  const native = getNativeModule();
  // A binding built before the core's lines were forwarded has neither.
  if (
    typeof native.forwardCoreLogs !== 'function' ||
    typeof native.setCoreLogLevel !== 'function'
  ) {
    return () => {};
  }
  if (!forwarding) {
    native.setCoreLogLevel(process.env['ORCHER_DEBUG'] ? DEBUG : WARN);
    native.forwardCoreLogs(writeCoreLog);
    forwarding = true;
  }
  if (!logger) {
    return () => {};
  }
  loggers.push(logger);
  return () => {
    const at = loggers.lastIndexOf(logger);
    if (at >= 0) {
      loggers.splice(at, 1);
    }
  };
}
