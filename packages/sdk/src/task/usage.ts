/**
 * What a task attempt used of a model: tokens, why the model stopped, and
 * what it cost. `ctx.recordUsage` records it, and the worker sends it to the
 * engine with the attempt's outcome.
 */

/** The longest finish reason the engine stores, in bytes. */
const MAX_FINISH_REASON_BYTES = 128;

/**
 * Everything one attempt recorded, added up across its model calls.
 * @internal
 */
export interface TaskUsage {
  inputTokens: number;
  outputTokens: number;
  finishReason: string;
  costMicros: bigint;
  currency: string;
}

/** An empty usage, for one attempt to record into. @internal */
export function newTaskUsage(): TaskUsage {
  return { inputTokens: 0, outputTokens: 0, finishReason: '', costMicros: 0n, currency: '' };
}

/** Nothing was recorded. @internal */
export function isEmptyUsage(usage: TaskUsage): boolean {
  return (
    usage.inputTokens === 0 &&
    usage.outputTokens === 0 &&
    usage.finishReason === '' &&
    usage.costMicros === 0n &&
    usage.currency === ''
  );
}

/** Tokens are whole numbers of 0 or more. @internal */
export function tokens(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a whole number of 0 or more, got ${value}`);
  }
  return value;
}

/**
 * `amount` in millionths, rounded half to even from its shortest decimal
 * form, so `0.0041` is 4,100 millionths; `undefined` for anything that is
 * not a finite amount of 0 or more.
 */
export function micros(amount: number | string): bigint | undefined {
  if (typeof amount === 'number' && !Number.isFinite(amount)) return undefined;
  // A number's `String` is its shortest round-trip digits.
  const match = /^\+?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(String(amount).trim());
  if (!match || (match[1] === '' && (match[2] ?? '') === '')) return undefined;
  const [, whole, fraction = '', exponent = '0'] = match;
  // The digits as one integer, with the decimal point `point` places in.
  let digits = (whole + fraction).replace(/^0+/, '') || '0';
  const point = fraction.length - Number(exponent) - 6;
  if (point <= 0) {
    return BigInt(digits) * 10n ** BigInt(-point);
  }
  if (point > digits.length + 1) {
    digits = digits.padStart(point + 1, '0');
  } else if (point > digits.length) {
    digits = '0' + digits;
  }
  const kept = BigInt(digits.slice(0, digits.length - point) || '0');
  const rest = digits.slice(digits.length - point);
  const first = rest.charCodeAt(0) - 48;
  const roundUp = first > 5 || (first === 5 && (/[1-9]/.test(rest.slice(1)) || kept % 2n === 1n));
  return kept + (roundUp ? 1n : 0n);
}

/**
 * One model call's usage, from `ctx.recordUsage`. Its methods add what the
 * call also reported, and chain.
 *
 * @example
 * ```typescript
 * const reply = await openai.chat.completions.create(request);
 * ctx
 *   .recordUsage(reply.usage.prompt_tokens, reply.usage.completion_tokens)
 *   .finishReason(reply.choices[0].finish_reason)
 *   .cost(0.0041, 'USD');
 * ```
 */
export class UsageRecord {
  /** @internal */
  constructor(private readonly usage: TaskUsage) {}

  /**
   * Say why the model stopped, as the provider names it, for example
   * `'stop'`, `'length'` or `'tool_calls'`. The last call's reason is the
   * attempt's. Throws over 128 bytes.
   */
  finishReason(reason: string): this {
    if (typeof reason !== 'string') {
      throw new TypeError(`A finish reason is a string, got ${String(reason)}`);
    }
    if (new TextEncoder().encode(reason).length > MAX_FINISH_REASON_BYTES) {
      throw new RangeError(
        `A finish reason is at most ${MAX_FINISH_REASON_BYTES} bytes, got ${JSON.stringify(reason)}`
      );
    }
    this.usage.finishReason = reason;
    return this;
  }

  /**
   * Say what the call cost, in `currency`'s main unit: `0.0041, 'USD'` is
   * $0.0041. `currency` is an ISO 4217 code. An attempt's costs add up, so
   * every call of one attempt gives the same currency.
   *
   * The amount is kept exact to a millionth of the unit. Pass a decimal
   * string, such as `'0.0041'`, to give it digit for digit.
   */
  cost(amount: number | string, currency: string): this {
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
      throw new RangeError(
        `A currency is an ISO 4217 code of three upper-case letters, got ${JSON.stringify(currency)}`
      );
    }
    const amountMicros =
      typeof amount === 'number' || typeof amount === 'string' ? micros(amount) : undefined;
    if (amountMicros === undefined) {
      throw new RangeError(`A cost is a finite amount of 0 or more, got ${String(amount)}`);
    }
    if (this.usage.currency !== '' && this.usage.currency !== currency) {
      throw new RangeError(
        `This attempt's cost is in ${this.usage.currency}; record every cost of one attempt ` +
          `in the same currency, not ${currency}`
      );
    }
    this.usage.currency = currency;
    this.usage.costMicros += amountMicros;
    return this;
  }
}
