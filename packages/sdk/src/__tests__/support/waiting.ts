import type { WorkflowContext } from '../../workflow/context';

/**
 * Runs a durable call that has to wait and returns why it is waiting.
 * A waiting call never settles, so this gives it one turn of the event loop
 * and fails if it returned or threw instead.
 */
export async function waiting(ctx: WorkflowContext, call: Promise<unknown>): Promise<string> {
  const pending = Symbol('pending');
  let outcome: unknown;
  try {
    outcome = await Promise.race([
      call.then((value) => ({ returned: value })),
      new Promise<typeof pending>((resolve) => setImmediate(() => resolve(pending))),
    ]);
  } catch (error) {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    throw new Error(`expected the call to wait, but it threw: ${detail}`);
  }
  if (outcome !== pending) {
    const { returned } = outcome as { returned: unknown };
    throw new Error(`expected the call to wait, but it returned: ${describe(returned)}`);
  }
  if (!ctx.wasSuspensionRequested()) {
    throw new Error('the call did not settle, but the context recorded no suspension');
  }
  return ctx.suspensionReason();
}

function describe(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
