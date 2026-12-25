/**
 * JSON that can't be read fails without repeating what it held.
 */
import { parseJson } from '../json-text';
import { fromPayload } from '../protobuf/payload';
import { EventHelpers } from '../../workflow/events';

const SECRET = '4111-SECRET-1111';

const unreadable = [
  SECRET,
  `{"card":${SECRET}}`,
  `{"card":"${SECRET}"`,
  `["${SECRET}" 1]`,
  `{"${SECRET}"}`,
  `x at position 4111`,
];

function thrown(read: () => unknown): Error {
  try {
    read();
  } catch (error) {
    return error as Error;
  }
  throw new Error('nothing was thrown');
}

describe('parseJson', () => {
  it('reads JSON', () => {
    expect(parseJson('{"a":[1,"b"]}')).toEqual({ a: [1, 'b'] });
  });

  it.each(unreadable)('never repeats the text of %s', (text) => {
    const error = thrown(() => parseJson(text, "a task's input"));
    expect(error).toBeInstanceOf(SyntaxError);
    const shown = `${error.message} ${error.stack} ${String(error.cause)}`;
    expect(shown).not.toContain('SECRET');
    expect(shown).not.toContain('4111');
    expect(error.message).toContain("a task's input is not valid JSON");
  });

  it('says where the text stops being JSON', () => {
    expect(thrown(() => parseJson('{"a":1 x}')).message).toMatch(/at position \d+/);
    expect(thrown(() => parseJson('{"a":')).message).toContain('ends too early');
    expect(thrown(() => parseJson('  ')).message).toContain('it is empty');
  });

  it.each(unreadable)('keeps the payload readers from repeating %s', (text) => {
    const data = new TextEncoder().encode(text);
    const payloadError = thrown(() => fromPayload({ data, metadata: {} } as never));
    expect(payloadError.message).toContain('not valid JSON');
    expect(payloadError.message).not.toContain('SECRET');
    expect(payloadError.message).not.toContain('4111');
    const eventError = thrown(() => EventHelpers.deserialize(text));
    expect(eventError.message).toContain('an event is not valid JSON');
    expect(eventError.message).not.toContain('SECRET');
  });
});
