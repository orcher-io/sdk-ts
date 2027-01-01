/**
 * Where a client or worker finds the engine when the code does not say.
 *
 * A value set in code always wins. An empty one counts as not set, and so does
 * a variable that is unset or blank. Every Orcher SDK reads the same variables
 * in the same way.
 *
 * @module
 */

/** The engine's address. */
export const SERVER_URL_ENV = 'ORCHER_SERVER_URL';
/** The namespace. */
export const NAMESPACE_ENV = 'ORCHER_NAMESPACE';
/** The API key. */
export const API_KEY_ENV = 'ORCHER_API_KEY';

/** The address used when neither the code nor `ORCHER_SERVER_URL` gives one. */
export const DEFAULT_SERVER_URL = 'http://localhost:50051';
/** The namespace used when neither the code nor `ORCHER_NAMESPACE` gives one. */
export const DEFAULT_NAMESPACE = 'default';

/** A variable's value, trimmed, or undefined when it is unset or blank. */
export function variable(name: string): string | undefined {
  return given(process.env[name]);
}

/** `value` unless it is blank, else `ORCHER_SERVER_URL`, else the local engine. */
export function serverUrlOr(value?: string): string {
  return given(value) ?? variable(SERVER_URL_ENV) ?? DEFAULT_SERVER_URL;
}

/** `value` unless it is blank, else `ORCHER_NAMESPACE`, else `'default'`. */
export function namespaceOr(value?: string): string {
  return given(value) ?? variable(NAMESPACE_ENV) ?? DEFAULT_NAMESPACE;
}

/**
 * `value` unless it is blank, else `ORCHER_API_KEY`, else no key. With
 * `noApiKey` there is no key, whatever the variable holds.
 *
 * @throws Error if both a key and `noApiKey` are given.
 */
export function apiKeyOr(value?: string, noApiKey = false): string | undefined {
  if (noApiKey) {
    if (given(value) !== undefined) {
      throw new Error('give apiKey or noApiKey, not both');
    }
    return undefined;
  }
  return given(value) ?? variable(API_KEY_ENV);
}

function given(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
