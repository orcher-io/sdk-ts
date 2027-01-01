import { logText } from '../log-text';

describe('logText', () => {
  it('writes line breaks and tabs as their short escapes', () => {
    expect(logText('order-1\nTask failed: other')).toBe('order-1\\nTask failed: other');
    expect(logText('a\r\nb\tc')).toBe('a\\r\\nb\\tc');
  });

  it('writes other control characters and the Unicode separators as \\uXXXX', () => {
    expect(logText('a\u0000b\u001bc\u007fd\u0085e\u2028f\u2029')).toBe(
      'a\\u0000b\\u001Bc\\u007Fd\\u0085e\\u2028f\\u2029'
    );
  });

  it('leaves everything else as it is, backslashes included', () => {
    expect(logText('ordre-ø 注文 \\n "x"')).toBe('ordre-ø 注文 \\n "x"');
    expect(logText(undefined)).toBe('undefined');
  });
});
