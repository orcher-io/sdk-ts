/** The highest task priority the engine carries: it is a uint32. */
export const MAX_TASK_PRIORITY = 2 ** 32 - 1;

/**
 * Returns `priority` unchanged when it is a whole number from 0 to
 * {@link MAX_TASK_PRIORITY}, or undefined when it is undefined.
 *
 * @throws RangeError for any other value.
 */
export function checkPriority(priority: number | undefined): number | undefined {
  if (priority === undefined) {
    return undefined;
  }
  if (!Number.isInteger(priority) || priority < 0 || priority > MAX_TASK_PRIORITY) {
    throw new RangeError(
      `a task priority is a whole number from 0 to ${MAX_TASK_PRIORITY}, got ${String(priority)}`
    );
  }
  return priority;
}
