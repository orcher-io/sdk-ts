/**
 * Reading JSON text without repeating it in an error.
 *
 * V8's own message quotes what it read (`Unexpected token 'S', "..." is not
 * valid JSON`). Error messages must not repeat the value, so the error thrown
 * here says only what was read and where the text stops being JSON, with no
 * cause attached. The original message is written to `console.debug` when
 * `ORCHER_DEBUG` is set.
 */

/**
 * `JSON.parse(text)`, throwing a `SyntaxError` that names `what` and the
 * position, never the text.
 *
 * @param text - The JSON text
 * @param what - What the text is, as the error calls it, such as "a task's input"
 */
export function parseJson(text: string, what = 'a payload'): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    if (typeof process !== 'undefined' && process.env?.['ORCHER_DEBUG']) {
      console.debug(`[orcher] ${what} is not valid JSON: ${error.message}`);
    }
    throw new SyntaxError(`${what} is not valid JSON${where(error.message, text)}`);
  }
}

/** Where the text stops being JSON, by numbers alone. */
function where(message: string, text: string): string {
  if (text.trim().length === 0) {
    return ': it is empty';
  }
  if (/end of JSON input/.test(message)) {
    return ': it ends too early';
  }
  // Anchored: V8 can quote the text before this, and the text may hold the same words.
  const position = / in JSON at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(message);
  return position ? ` at position ${position[1]}` : '';
}
