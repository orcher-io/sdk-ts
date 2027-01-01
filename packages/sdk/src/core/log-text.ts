/**
 * A value as it goes into a log line: control characters, and the Unicode
 * line and paragraph separators, are written as escapes, so that a value
 * cannot end the line or start one that looks like the worker's own.
 * `\n`, `\r` and `\t` keep their short forms; the rest become `\uXXXX`.
 * Nothing else changes, backslashes included.
 */
export function logText(value: unknown): string {
  return String(value).replace(UNSAFE, escape);
}

// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

function escape(char: string): string {
  switch (char) {
    case '\n':
      return '\\n';
    case '\r':
      return '\\r';
    case '\t':
      return '\\t';
    default:
      return `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
  }
}
