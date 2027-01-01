/**
 * The handle a client uses to observe and control one workflow execution.
 *
 * @module @orcher/sdk
 */

import { ClientError, TimeoutError } from '../core/errors';
import { hasValidNameCharacters, NAME_RULE } from '../core/names';
import { wrapWorkflowError, wrapWorkflowResultError } from '../errors/from-native';
import type { NativeClientHandle, Disposable, WorkflowExecutionDescription } from '../core/types';
import { WorkflowStatus } from '../core/types';
import * as protocol from './protocol';
import { DEFAULT_STREAM, StreamReader, type StreamReadOptions } from '../stream';
import type { CancelOptions, WorkflowUpdateOptions } from './types';
import { Duration, durationToMillis } from '../workflow/types';

/**
 * Validation and serialization for event, query, and update names and payloads.
 *
 * @internal
 */
class EventHelpers {
  /**
   * Check that a name is non-empty, at most 255 characters, and uses only the
   * allowed characters.
   *
   * @param eventName - Name to validate
   * @throws {ClientError} If the name is invalid
   */
  static validateEventName(eventName: string): void {
    if (!eventName || eventName.trim().length === 0) {
      throw new ClientError('Event name must be a non-empty string');
    }

    if (eventName.length > 255) {
      throw new ClientError('Event name must not exceed 255 characters');
    }

    if (!hasValidNameCharacters(eventName)) {
      throw new ClientError(`Event name must contain only ${NAME_RULE}`);
    }
  }

  /**
   * Serialize a payload to JSON. Strings are passed through unchanged.
   *
   * @param payload - Payload to serialize
   * @returns Serialized payload
   */
  static serialize(payload: unknown): string {
    if (typeof payload === 'string') {
      return payload;
    }
    return JSON.stringify(payload);
  }
}

/**
 * Handle for observing and controlling one workflow execution.
 *
 * Returned by `Client.startWorkflow` and `Client.getWorkflowHandle`.
 *
 * @example
 * ```typescript
 * const handle = await client.startWorkflow({
 *   workflowId: 'order-123',
 *   workflowType: 'orderWorkflow',
 *   taskQueue: 'orders',
 *   args: [{ orderId: 123 }]
 * });
 *
 * const result = await handle.result();
 * console.log('Workflow result:', result);
 * ```
 */
export class WorkflowHandle<T = unknown> implements Disposable {
  private disposed = false;

  /**
   * @internal
   */
  constructor(
    private readonly client: NativeClientHandle,
    public readonly workflowId: string,
    public readonly runId?: string
  ) {}

  /** A handle to one run of this workflow, rather than its latest. */
  forRun(runId: string): WorkflowHandle<T> {
    if (typeof runId !== 'string' || runId === '') {
      throw new ClientError('forRun needs a run id');
    }
    return new WorkflowHandle<T>(this.client, this.workflowId, runId);
  }

  /** The workflow, and its run when the handle names one. */
  private get ref(): { workflowId: string; runId: string } {
    return { workflowId: this.workflowId, runId: this.runId ?? '' };
  }

  /**
   * Read a stream the run's tasks write, live.
   *
   * Iterate the reader for its chunks: it waits for each as it is written and
   * ends once the run has ended and every chunk is read, going on into the
   * run that continues it unless `followRuns` is false. Keep
   * `reader.nextOffset` to resume after a disconnect.
   *
   * @example
   * ```typescript
   * for await (const chunk of handle.stream('tokens')) {
   *   process.stdout.write(String(chunk.value));
   * }
   * ```
   */
  stream(
    name: string = DEFAULT_STREAM,
    options: StreamReadOptions & { followRuns?: boolean } = {}
  ): StreamReader {
    this.ensureNotDisposed();
    return new StreamReader(
      async (read) => {
        try {
          return protocol.expect(
            await protocol.call(this.client, { oneofKind: 'readStream', readStream: read }),
            'streamChunks'
          ).streamChunks;
        } catch (err) {
          throw wrapWorkflowError(
            err,
            `Failed to read stream ${read.stream} of workflow ${this.workflowId}`,
            this.workflowId
          );
        }
      },
      { oneofKind: 'workflow', workflow: this.ref },
      name,
      options,
      options.followRuns ?? true
    );
  }

  /**
   * Wait for the workflow to complete and return its result.
   *
   * A workflow that ended without a result rejects with the subclass of
   * `WorkflowOutcomeError` for how it ended. All of them are `WorkflowError`s
   * and `OrcherError`s.
   *
   * @returns Promise that resolves with the workflow result
   * @throws {WorkflowFailedError} If the workflow failed; `failure` holds what the server recorded
   * @throws {WorkflowCanceledError} If the workflow was canceled
   * @throws {WorkflowTerminatedError} If the workflow was terminated
   * @throws {WorkflowTimedOutError} If the workflow exceeded its execution timeout
   * @throws {OrcherError} If the result could not be read, for example because
   *   the workflow does not exist (`WorkflowError` with code `WORKFLOW_NOT_FOUND`)
   *
   * @example
   * ```typescript
   * const result = await handle.result();
   * console.log('Result:', result);
   * ```
   */
  async result(): Promise<T> {
    this.ensureNotDisposed();

    try {
      const answer = protocol.expect(
        await protocol.call(this.client, {
          oneofKind: 'waitForResult',
          waitForResult: { workflow: this.ref },
        }),
        'result'
      );
      return protocol.decodeJson(answer.result.value) as T;
    } catch (err) {
      throw this.resultError(err);
    }
  }

  /**
   * The error for a failed wait on the result. A run that ended without a
   * result is refused with how it ended, which picks the error's subclass.
   */
  private resultError(err: unknown): Error {
    const outcome = this.runId
      ? { workflowId: this.workflowId, runId: this.runId }
      : { workflowId: this.workflowId };
    const status = err instanceof protocol.RefusedCall ? err.status : undefined;
    return wrapWorkflowResultError(err, outcome, status);
  }

  /**
   * Wait for the workflow result, giving up after a timeout.
   *
   * The timeout only bounds how long this call waits; the workflow keeps
   * running.
   *
   * @param timeout - How long to wait, a `Duration`; must be positive
   * @returns Promise that resolves with the workflow result
   * @throws {TimeoutError} If the workflow does not complete within the timeout
   * @throws {ClientError} If `timeout` is not positive
   * @throws {WorkflowOutcomeError} If the workflow ended without a result; the
   *   subclasses are those of {@link WorkflowHandle.result}
   *
   * @example
   * ```typescript
   * try {
   *   const result = await handle.resultWithTimeout(Duration.fromSeconds(5));
   * } catch (err) {
   *   if (err instanceof TimeoutError) {
   *     console.log('Workflow did not complete within 5 seconds');
   *   }
   * }
   * ```
   */
  async resultWithTimeout(timeout: Duration): Promise<T> {
    this.ensureNotDisposed();

    const timeoutMs = durationToMillis(timeout);
    if (!(timeoutMs > 0)) {
      throw new ClientError('Timeout must be a positive number');
    }

    // A timeout throws rather than resolving `null`, so it cannot be confused
    // with a workflow that legitimately produced no value. This matches the
    // other SDKs: Rust yields Err(Timeout) and Python raises TimeoutError.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(new TimeoutError(`Timed out after ${timeoutMs}ms waiting for workflow result`)),
        timeoutMs
      );
    });

    try {
      return await Promise.race([this.result(), timeoutPromise]);
    } catch (err) {
      // Rethrow the TimeoutError as is: rewrapping it would break
      // `instanceof TimeoutError` for the caller.
      if (err instanceof TimeoutError) {
        throw err;
      }
      throw wrapWorkflowError(err, 'Failed to get workflow result', this.workflowId);
    } finally {
      // Clear the timer so it does not keep the event loop alive after the
      // result has arrived.
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Get the current status of the workflow.
   *
   * A status string the SDK does not recognize maps to `WorkflowStatus.Unknown`.
   *
   * @returns Promise that resolves with the workflow status
   * @throws {OrcherError} If the status check fails
   *
   * @example
   * ```typescript
   * const status = await handle.status();
   * if (status === WorkflowStatus.Completed) {
   *   console.log('Workflow completed');
   * }
   * ```
   */
  async status(): Promise<WorkflowStatus> {
    this.ensureNotDisposed();

    try {
      const answer = protocol.expect(
        await protocol.call(this.client, {
          oneofKind: 'getStatus',
          getStatus: { workflow: this.ref },
        }),
        'status'
      );
      return protocol.statusOf(answer.status) ?? WorkflowStatus.Unknown;
    } catch (err) {
      throw wrapWorkflowError(err, 'Failed to get workflow status', this.workflowId);
    }
  }

  /**
   * Describe this workflow execution.
   *
   * Returns metadata about the execution, including status, timing, pending
   * tasks, timers and events, and configuration.
   *
   * @returns Promise that resolves with the workflow execution description
   * @throws {OrcherError} If the describe call fails
   *
   * @example
   * ```typescript
   * const description = await handle.describe();
   * console.log('Status:', description.status);
   * console.log('Pending tasks:', description.pendingTasks);
   * ```
   */
  async describe(): Promise<WorkflowExecutionDescription> {
    this.ensureNotDisposed();

    try {
      const answer = protocol.expect(
        await protocol.call(this.client, {
          oneofKind: 'describe',
          describe: { workflow: this.ref },
        }),
        'description'
      );
      return protocol.description(answer.description);
    } catch (err) {
      throw wrapWorkflowError(
        err,
        `Failed to describe workflow ${this.workflowId}`,
        this.workflowId
      );
    }
  }

  /**
   * Request cancellation of the workflow.
   *
   * The workflow may handle cancellation gracefully or ignore it. Use
   * {@link WorkflowHandle.terminate} to stop it unconditionally.
   *
   * @param options - `cleanupTimeout` limits how long the workflow may spend
   *   cleaning up before the engine terminates it (a {@link Duration} or
   *   milliseconds). Engines from before cancellation cleanup ignore it and
   *   cancel at once.
   * @throws {ClientError} If `cleanupTimeout` is negative or not a finite number
   * @throws {OrcherError} If the cancellation request fails
   *
   * @example
   * ```typescript
   * await handle.cancel();
   * await handle.cancel({ cleanupTimeout: Duration.fromSeconds(30) });
   * ```
   */
  async cancel(options: CancelOptions = {}): Promise<void> {
    this.ensureNotDisposed();

    const cleanupTimeout =
      options.cleanupTimeout === undefined
        ? undefined
        : durationToMillis(options.cleanupTimeout, 'cleanupTimeout');
    if (cleanupTimeout !== undefined && !(Number.isFinite(cleanupTimeout) && cleanupTimeout >= 0)) {
      throw new ClientError(`cleanupTimeout must not be negative, got ${cleanupTimeout} ms`);
    }

    try {
      await protocol.call(this.client, {
        oneofKind: 'cancel',
        cancel: {
          workflow: this.ref,
          ...(cleanupTimeout === undefined
            ? {}
            : { cleanupTimeout: protocol.duration(cleanupTimeout) }),
        },
      });
    } catch (err) {
      throw wrapWorkflowError(err, 'Failed to cancel workflow', this.workflowId);
    }
  }

  /**
   * Terminate the workflow immediately.
   *
   * The workflow gets no chance to clean up or handle the termination.
   *
   * @param reason - Optional reason for termination
   * @throws {OrcherError} If termination fails
   *
   * @example
   * ```typescript
   * await handle.terminate('User requested termination');
   * ```
   */
  async terminate(reason?: string): Promise<void> {
    this.ensureNotDisposed();

    try {
      await protocol.call(this.client, {
        oneofKind: 'terminate',
        terminate: { workflow: this.ref, reason: reason ?? '' },
      });
    } catch (err) {
      throw wrapWorkflowError(err, 'Failed to terminate workflow', this.workflowId);
    }
  }

  /**
   * Reset the workflow to a specific journal point and re-execute from there.
   *
   * Creates an execution that replays the journal up to `targetEventId`,
   * then makes fresh decisions from that point. The current execution is
   * marked with terminal status "reset".
   *
   * @param targetEventId - Journal event id to reset to; events up to and including it are kept
   * @param reason - Human-readable reason for the reset
   * @returns The id of the execution the reset created
   * @throws {OrcherError} If the workflow is not found or the event id is invalid
   *
   * @example
   * ```typescript
   * const newExecutionId = await handle.reset(5, 'Bad deployment caused failures');
   * ```
   */
  async reset(targetEventId: number, reason?: string): Promise<string> {
    this.ensureNotDisposed();

    try {
      const answer = protocol.expect(
        await protocol.call(this.client, {
          oneofKind: 'reset',
          reset: { workflow: this.ref, eventId: String(targetEventId), reason: reason ?? '' },
        }),
        'resetTo'
      );
      return answer.resetTo.runId;
    } catch (err) {
      throw wrapWorkflowError(err, 'Failed to reset workflow', this.workflowId);
    }
  }

  /**
   * Send an event to the running workflow.
   *
   * Events let external systems send asynchronous messages to a running
   * workflow. The workflow waits for them with `ctx.waitForEvent()` or
   * `ctx.waitForEventWithTimeout()`.
   *
   * @param eventName - Name of the event to send
   * @param payload - Event payload, serialized to JSON
   * @throws {ClientError} If the event name is invalid
   * @throws {OrcherError} If sending the event fails
   *
   * @example
   * ```typescript
   * await handle.sendEvent('approve', {
   *   approved: true,
   *   approver: 'manager@company.com',
   *   reason: 'Order verified',
   *   timestamp: new Date().toISOString(),
   * });
   * ```
   *
   * @example
   * ```typescript
   * // Typed payload
   * interface ApprovalData {
   *   approved: boolean;
   *   approver: string;
   *   reason: string;
   * }
   *
   * await handle.sendEvent<ApprovalData>('approve', {
   *   approved: true,
   *   approver: 'manager@company.com',
   *   reason: 'Verified',
   * });
   * ```
   */
  async sendEvent<TPayload = unknown>(eventName: string, payload?: TPayload): Promise<void> {
    this.ensureNotDisposed();

    try {
      EventHelpers.validateEventName(eventName);

      await protocol.call(this.client, {
        oneofKind: 'sendEvent',
        sendEvent: { workflow: this.ref, eventName, payload: protocol.encodeJson(payload) },
      });
    } catch (err) {
      if (err instanceof ClientError) {
        throw err;
      }
      throw wrapWorkflowError(
        err,
        `Failed to send event '${eventName}' to workflow ${this.workflowId}`,
        this.workflowId
      );
    }
  }

  /**
   * Query the workflow state.
   *
   * A query reads the current state of a running workflow without modifying
   * it. The workflow must register a handler for it, for example with
   * `ctx.registerQueryHandler()`.
   *
   * @param queryName - Name of the query to execute
   * @param args - Optional arguments passed to the query handler
   * @param _options - Accepted for API compatibility; not used
   * @returns Promise that resolves with the query result
   * @throws {ClientError} If the query name is invalid
   * @throws {OrcherError} If the query execution fails
   *
   * @example
   * ```typescript
   * const status = await handle.query<string>('getOrderStatus');
   * console.log('Order status:', status);
   * ```
   *
   * @example
   * ```typescript
   * // Typed result
   * interface OrderData {
   *   orderId: string;
   *   status: string;
   *   total: number;
   * }
   *
   * const order = await handle.query<OrderData>('getOrderData');
   * console.log('Order:', order.orderId, order.status);
   * ```
   */
  async query<TResult = unknown>(
    queryName: string,
    args?: unknown,
    _options?: { timeout?: Duration }
  ): Promise<TResult> {
    this.ensureNotDisposed();

    try {
      EventHelpers.validateEventName(queryName);

      const answer = protocol.expect(
        await protocol.call(this.client, {
          oneofKind: 'query',
          query: { workflow: this.ref, queryName, args: protocol.encodeJson(args) },
        }),
        'value'
      );
      return protocol.decodeJson(answer.value) as TResult;
    } catch (err) {
      if (err instanceof ClientError) {
        throw err;
      }
      throw wrapWorkflowError(
        err,
        `Failed to query workflow ${this.workflowId} with query '${queryName}'`,
        this.workflowId
      );
    }
  }

  /**
   * Send an update to the workflow.
   *
   * An update is a synchronous mutation: it can read and modify workflow
   * state, and its result is journaled so replay reproduces it.
   *
   * @typeParam TResult - Expected return type of the update
   * @param updateName - Name of the update handler to invoke
   * @param args - Optional arguments to pass to the update handler
   * @param options - `updateId` names the update, so a retried call joins it
   * @returns The update result
   * @throws {ClientError} If the update name is invalid
   * @throws {OrcherError} If the update fails or is rejected
   *
   * @example
   * ```typescript
   * const result = await handle.update<string>('approveOrder', { approved: true });
   * console.log('Update result:', result);
   *
   * // Under the caller's own request id, so a retry joins the same update:
   * await handle.update('addItem', item, { updateId: request.id });
   * ```
   */
  async update<TResult = unknown>(
    updateName: string,
    args?: unknown,
    options: WorkflowUpdateOptions = {}
  ): Promise<TResult> {
    this.ensureNotDisposed();

    try {
      EventHelpers.validateEventName(updateName);
      const updateId = options.updateId;
      if (updateId !== undefined && (typeof updateId !== 'string' || updateId === '')) {
        throw new ClientError(
          'updateId must be a string that is not empty; leave it out to let the SDK choose one'
        );
      }

      const answer = protocol.expect(
        await protocol.call(this.client, {
          oneofKind: 'update',
          update: {
            workflow: this.ref,
            updateName,
            args: protocol.encodeJson(args),
            updateId: updateId ?? '',
          },
        }),
        'value'
      );
      return protocol.decodeJson(answer.value) as TResult;
    } catch (err) {
      if (err instanceof ClientError) {
        throw err;
      }
      throw wrapWorkflowError(
        err,
        `Failed to update workflow ${this.workflowId} with update '${updateName}'`,
        this.workflowId
      );
    }
  }

  /**
   * Mark the handle as disposed. After disposal, the handle cannot be used.
   */
  dispose(): void {
    if (!this.disposed) {
      this.disposed = true;
    }
  }

  /**
   * Dispose the handle at the end of a `using` block.
   *
   * @example
   * ```typescript
   * {
   *   using handle = await client.startWorkflow(...);
   *   await handle.result();
   * } // Automatically disposed here
   * ```
   */
  [Symbol.dispose](): void {
    this.dispose();
  }

  private ensureNotDisposed(): void {
    if (this.disposed) {
      throw new ClientError('Workflow handle has been disposed');
    }
  }
}
