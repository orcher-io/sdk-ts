/**
 * Execution-layer error types for the Orcher TypeScript SDK.
 *
 * This module provides:
 * - A base error class with error codes and severity
 * - Workflow, task, worker, serialization, and configuration errors
 * - Retryable vs permanent classification
 * - Type guards and conversion helpers
 *
 * @packageDocumentation
 */

import { OrcherError, ClientError } from '../core/errors';
import type { ErrorCode as TransportErrorCode } from '../core/types';
import { Duration, durationToMillis } from '../workflow/types';

/**
 * Error codes for the execution layer (workflows, tasks, workers).
 */
export enum ErrorCode {
  // Generic errors (1000-1099)
  UNKNOWN = 'UNKNOWN',
  INTERNAL = 'INTERNAL',
  CONFIGURATION = 'CONFIGURATION',
  SERIALIZATION = 'SERIALIZATION',
  NETWORK = 'NETWORK',
  TIMEOUT = 'TIMEOUT',

  // Workflow errors (2000-2099)
  WORKFLOW_EXECUTION_FAILED = 'WORKFLOW_EXECUTION_FAILED',
  WORKFLOW_TIMEOUT = 'WORKFLOW_TIMEOUT',
  WORKFLOW_CANCELED = 'WORKFLOW_CANCELED',
  WORKFLOW_TERMINATED = 'WORKFLOW_TERMINATED',
  WORKFLOW_NOT_FOUND = 'WORKFLOW_NOT_FOUND',
  WORKFLOW_ALREADY_EXISTS = 'WORKFLOW_ALREADY_EXISTS',
  WORKFLOW_PANIC = 'WORKFLOW_PANIC',
  WORKFLOW_NON_DETERMINISTIC = 'WORKFLOW_NON_DETERMINISTIC',
  WORKFLOW_INVALID_STATE = 'WORKFLOW_INVALID_STATE',
  WORKFLOW_REPLAY_ERROR = 'WORKFLOW_REPLAY_ERROR',
  WORKFLOW_VERSION_MISMATCH = 'WORKFLOW_VERSION_MISMATCH',
  WORKFLOW_SUSPENDED = 'WORKFLOW_SUSPENDED',

  // Task errors (3000-3099)
  TASK_EXECUTION_FAILED = 'TASK_EXECUTION_FAILED',
  TASK_TIMEOUT = 'TASK_TIMEOUT',
  TASK_CANCELED = 'TASK_CANCELED',
  TASK_NOT_FOUND = 'TASK_NOT_FOUND',
  TASK_ALREADY_COMPLETED = 'TASK_ALREADY_COMPLETED',
  TASK_PANIC = 'TASK_PANIC',
  TASK_RETRY_LIMIT_EXCEEDED = 'TASK_RETRY_LIMIT_EXCEEDED',
  TASK_INVALID_INPUT = 'TASK_INVALID_INPUT',
  TASK_HEARTBEAT_FAILED = 'TASK_HEARTBEAT_FAILED',
  TASK_HEARTBEAT_TIMEOUT = 'TASK_HEARTBEAT_TIMEOUT',

  // Client errors (4000-4099)
  CLIENT_CONNECTION_FAILED = 'CLIENT_CONNECTION_FAILED',
  CLIENT_INVALID_REQUEST = 'CLIENT_INVALID_REQUEST',
  CLIENT_UNAUTHORIZED = 'CLIENT_UNAUTHORIZED',
  CLIENT_NOT_FOUND = 'CLIENT_NOT_FOUND',
  CLIENT_CONFLICT = 'CLIENT_CONFLICT',
  CLIENT_RATE_LIMITED = 'CLIENT_RATE_LIMITED',

  // Service errors (5000-5099)
  SERVICE_NOT_RUNNING = 'SERVICE_NOT_RUNNING',
  SERVICE_ALREADY_RUNNING = 'SERVICE_ALREADY_RUNNING',
  SERVICE_SHUTDOWN = 'SERVICE_SHUTDOWN',
  SERVICE_REGISTRATION_FAILED = 'SERVICE_REGISTRATION_FAILED',
  SERVICE_WORKER_FAILED = 'SERVICE_WORKER_FAILED',

  // Child workflow errors (6000-6099)
  CHILD_WORKFLOW_FAILED = 'CHILD_WORKFLOW_FAILED',
  CHILD_WORKFLOW_TIMEOUT = 'CHILD_WORKFLOW_TIMEOUT',
  CHILD_WORKFLOW_CANCELED = 'CHILD_WORKFLOW_CANCELED',

  // Event errors (7000-7099)
  EVENT_ERROR = 'EVENT_ERROR',
  EVENT_NOT_FOUND = 'EVENT_NOT_FOUND',
  EVENT_TIMEOUT = 'EVENT_TIMEOUT',

  // Query errors (8000-8099)
  QUERY_ERROR = 'QUERY_ERROR',
  QUERY_NOT_FOUND = 'QUERY_NOT_FOUND',
  QUERY_FAILED = 'QUERY_FAILED',

  // What an application's own handler refused or failed with
  UPDATE_REJECTED = 'UPDATE_REJECTED',
  UPDATE_FAILED = 'UPDATE_FAILED',
  ACTOR_OPERATION_FAILED = 'ACTOR_OPERATION_FAILED',
}

/**
 * Error severity levels.
 */
export enum ErrorSeverity {
  /** Informational: expected control flow rather than a failure. */
  INFO = 'INFO',
  /** A recoverable error. */
  WARNING = 'WARNING',
  /** A failure that may be retryable. */
  ERROR = 'ERROR',
  /** A fatal error; never retryable. */
  CRITICAL = 'CRITICAL',
}

/**
 * Base class for execution-layer errors (workflow, task, worker).
 *
 * Extends {@link OrcherError} with:
 * - An execution-layer error code
 * - A severity level
 * - Retryability classification
 * - Additional context data
 *
 * @example
 * ```typescript
 * throw new OrchestrationError(
 *   'Failed to connect to server',
 *   ErrorCode.CLIENT_CONNECTION_FAILED,
 *   { serverUrl: 'localhost:50051' }
 * );
 * ```
 */
export class OrchestrationError extends OrcherError {
  /**
   * Error code, narrowed to the execution vocabulary.
   *
   * `declare` is required: the base class assigns `code`, and at ES2022 a
   * re-declared field would be emitted as a class field and overwrite that
   * assignment with `undefined` after `super()`.
   */
  declare public readonly code: ErrorCode;

  /** Error severity level. */
  public readonly severity: ErrorSeverity;

  /** Additional context data. */
  public readonly details?: any;

  /** When the error was created. */
  public readonly timestamp: Date;

  constructor(
    message: string,
    code: ErrorCode = ErrorCode.UNKNOWN,
    details?: any,
    severity: ErrorSeverity = ErrorSeverity.ERROR
  ) {
    // The two vocabularies are disjoint sets of strings over the same
    // primitive; the base stores whichever one its subtree uses.
    super(message, code as unknown as TransportErrorCode);
    this.name = 'OrchestrationError';
    this.severity = severity;
    this.details = details;
    this.timestamp = new Date();

    // Start the stack trace at the throw site (V8 only).
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, this.constructor);
    }

    // Set the prototype explicitly so instanceof works on subclasses.
    Object.setPrototypeOf(this, new.target.prototype);
  }

  /**
   * Whether the failed operation may be retried. The inverse of `isPermanent()`.
   *
   * @returns True if the operation should be retried
   */
  override isRetryable(): boolean {
    return !this.isPermanent();
  }

  /**
   * Whether this error is permanent, meaning a retry cannot succeed.
   *
   * Configuration, invalid-input, not-found, and determinism errors are
   * permanent, as is a taken workflow id, a run that ended without a result
   * (failed, cancelled, terminated or timed out) and any error with
   * `CRITICAL` severity: the same judgement sdk-core gives the Go and Java
   * SDKs.
   *
   * @returns True if the error is fatal and should not be retried
   */
  isPermanent(): boolean {
    const permanentCodes = [
      ErrorCode.CONFIGURATION,
      ErrorCode.WORKFLOW_NON_DETERMINISTIC,
      ErrorCode.WORKFLOW_VERSION_MISMATCH,
      ErrorCode.WORKFLOW_INVALID_STATE,
      ErrorCode.TASK_INVALID_INPUT,
      ErrorCode.CLIENT_INVALID_REQUEST,
      ErrorCode.CLIENT_UNAUTHORIZED,
      ErrorCode.CLIENT_NOT_FOUND,
      ErrorCode.WORKFLOW_NOT_FOUND,
      ErrorCode.WORKFLOW_ALREADY_EXISTS,
      ErrorCode.WORKFLOW_EXECUTION_FAILED,
      ErrorCode.WORKFLOW_CANCELED,
      ErrorCode.WORKFLOW_TERMINATED,
      ErrorCode.WORKFLOW_TIMEOUT,
      ErrorCode.TASK_NOT_FOUND,
      ErrorCode.UPDATE_REJECTED,
      ErrorCode.UPDATE_FAILED,
      ErrorCode.ACTOR_OPERATION_FAILED,
    ];

    return permanentCodes.includes(this.code) || this.severity === ErrorSeverity.CRITICAL;
  }

  /** Serialize the error, including severity, details, and stack, to a plain object. */
  override toJSON() {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      severity: this.severity,
      details: this.details,
      timestamp: this.timestamp.toISOString(),
      stack: this.stack,
    };
  }

  /** A short message for display: the message followed by the code. */
  toUserMessage(): string {
    return `${this.message} (${this.code})`;
  }
}

/**
 * JSON marker key that encodes a terminal task failure as an injected replay result.
 *
 * When the engine replays a task that failed terminally (durable task-failure mode), the
 * worker injects a sentinel object under this key instead of a success value. `executeTask`
 * and `execute` decode it on replay and throw a catchable {@link WorkflowError.taskFailed}.
 * The key must stay byte-identical across SDKs (Rust and TypeScript use
 * `__orcher_task_failed__`; Python aliases its key).
 */
export const TASK_FAILED_SENTINEL_KEY = '__orcher_task_failed__';

/**
 * Why a task failed, as the engine recorded it: `'application'` for a task
 * whose code threw, `'cancelled'` for a cancelled one, and so on. The names
 * are the kernel protocol's failure codes in lower case. New codes may be
 * added, so handle a value you do not recognize.
 */
export type TaskFailureCode =
  | 'unspecified'
  | 'application'
  | 'timed_out'
  | 'cancelled'
  | 'terminated'
  | 'non_determinism'
  | 'payload_too_large'
  | 'invalid_command';

/**
 * The failure a task failure error carries besides its task type, attempts and
 * reason.
 */
export interface TaskFailureDetails {
  /**
   * The failure's type, as a retry policy's non-retryable list names it: for
   * a task that threw, the error's name. Empty when there is none.
   */
  errorType?: string;
  /** Why the task failed. `'unspecified'` when the engine gave no code. */
  failureCode?: TaskFailureCode;
}

/** The failure type a cancelled task's failure is recorded under. */
const CANCELLED_FAILURE_TYPE = 'Cancelled';

/**
 * An error raised during workflow execution.
 *
 * Covers task failures, invalid state, determinism violations, and
 * client-side workflow conditions such as `WORKFLOW_NOT_FOUND`.
 */
export class WorkflowError extends OrchestrationError {
  constructor(message: string, code: ErrorCode, details?: any, severity?: ErrorSeverity) {
    super(message, code, details, severity);
    this.name = 'WorkflowError';
    Object.setPrototypeOf(this, WorkflowError.prototype);
  }

  /**
   * A task that failed after exhausting its attempts. `failure` is the
   * failure's type and code as the engine recorded them; see
   * {@link WorkflowError.taskErrorType} and {@link WorkflowError.isTaskCancelled}.
   */
  static taskFailed(
    taskType: string,
    attempts: number,
    reason: string,
    failure: TaskFailureDetails = {}
  ): WorkflowError {
    return new WorkflowError(
      `Task '${taskType}' failed after ${attempts} attempts: ${reason}`,
      ErrorCode.TASK_EXECUTION_FAILED,
      {
        taskType,
        attempts,
        reason,
        errorType: failure.errorType ?? '',
        failureCode: failure.failureCode ?? 'unspecified',
      }
    );
  }

  /**
   * The type of a task failure (code `TASK_EXECUTION_FAILED`), such as the
   * name of the error the task threw; empty for a failure of no particular
   * type, and `undefined` for any other error.
   */
  get taskErrorType(): string | undefined {
    if (this.code !== ErrorCode.TASK_EXECUTION_FAILED) {
      return undefined;
    }
    return typeof this.details?.errorType === 'string' ? this.details.errorType : '';
  }

  /**
   * Why a task failure (code `TASK_EXECUTION_FAILED`) failed, such as
   * `'application'` or `'cancelled'`; `undefined` for any other error.
   */
  get taskFailureCode(): TaskFailureCode | undefined {
    if (this.code !== ErrorCode.TASK_EXECUTION_FAILED) {
      return undefined;
    }
    return (this.details?.failureCode as TaskFailureCode | undefined) ?? 'unspecified';
  }

  /**
   * Whether this is a task failure for a task that was cancelled: its code is
   * `'cancelled'`, or its type is `'Cancelled'`, which is how an engine that
   * does not categorize failures records a cancellation.
   */
  get isTaskCancelled(): boolean {
    return this.taskFailureCode === 'cancelled' || this.taskErrorType === CANCELLED_FAILURE_TYPE;
  }

  /** A child workflow that failed. */
  static childWorkflowFailed(
    workflowType: string,
    workflowId: string,
    reason: string
  ): WorkflowError {
    return new WorkflowError(
      `Child workflow '${workflowType}' (${workflowId}) failed: ${reason}`,
      ErrorCode.CHILD_WORKFLOW_FAILED,
      { workflowType, workflowId, reason }
    );
  }

  /** Replay diverged from the recorded history. Critical severity. */
  static nonDeterministic(reason: string): WorkflowError {
    return new WorkflowError(
      `Non-deterministic workflow execution: ${reason}`,
      ErrorCode.WORKFLOW_NON_DETERMINISTIC,
      { reason },
      ErrorSeverity.CRITICAL
    );
  }

  /** The workflow exceeded its execution timeout. */
  static timeout(duration: Duration): WorkflowError {
    const ms = durationToMillis(duration);
    return new WorkflowError(
      `Workflow execution timed out after ${ms}ms`,
      ErrorCode.WORKFLOW_TIMEOUT,
      { durationMs: ms }
    );
  }

  /** The workflow was canceled. */
  static canceled(): WorkflowError {
    return new WorkflowError('Workflow was canceled', ErrorCode.WORKFLOW_CANCELED);
  }

  /** No workflow with this id exists. Critical severity. */
  static notFound(workflowId: string): WorkflowError {
    return new WorkflowError(
      `Workflow '${workflowId}' not found`,
      ErrorCode.WORKFLOW_NOT_FOUND,
      { workflowId },
      ErrorSeverity.CRITICAL
    );
  }

  /** The workflow is in an invalid state. Critical severity. */
  static invalidState(reason: string): WorkflowError {
    return new WorkflowError(
      `Invalid workflow state: ${reason}`,
      ErrorCode.WORKFLOW_INVALID_STATE,
      { reason },
      ErrorSeverity.CRITICAL
    );
  }

  /** The workflow version does not match the expected one. Critical severity. */
  static versionMismatch(expected: string, actual: string): WorkflowError {
    return new WorkflowError(
      `Version mismatch: expected ${expected}, got ${actual}`,
      ErrorCode.WORKFLOW_VERSION_MISMATCH,
      { expected, actual },
      ErrorSeverity.CRITICAL
    );
  }

  /**
   * The workflow is suspended, waiting on pending operations.
   *
   * Suspension is expected control flow, not a failure, so the severity is `INFO`.
   * The worker uses it to end an activation; it is never thrown into a
   * workflow's code. See {@link isWorkflowSuspension}.
   */
  static suspended(reason: string, pendingOperations: string[]): WorkflowError {
    // One is made for nearly every activation and its stack is never shown, so
    // skip capturing one: that is most of what constructing an error costs.
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;
    try {
      return new WorkflowError(
        `Workflow suspended: ${reason}`,
        ErrorCode.WORKFLOW_SUSPENDED,
        { reason, pendingOperations },
        ErrorSeverity.INFO
      );
    } finally {
      Error.stackTraceLimit = limit;
    }
  }
}

/**
 * What a workflow outcome error carries besides its message.
 */
export interface WorkflowOutcomeDetails {
  /** The workflow whose result was awaited. */
  workflowId: string;
  /** The run, when the handle names one. */
  runId?: string;
}

/**
 * Base class of the errors `WorkflowHandle.result()` rejects with when the
 * workflow ended without a result.
 *
 * Catch this for "the workflow did not complete", or one of its subclasses for
 * how it ended: {@link WorkflowFailedError}, {@link WorkflowCanceledError},
 * {@link WorkflowTerminatedError} or {@link WorkflowTimedOutError}. Each is a
 * `WorkflowError`, and so an `OrcherError`, so existing `instanceof` checks
 * keep matching.
 *
 * @example
 * ```typescript
 * try {
 *   await handle.result();
 * } catch (err) {
 *   if (err instanceof WorkflowFailedError) {
 *     console.error(`Workflow failed: ${err.failure}`);
 *   } else if (err instanceof WorkflowCanceledError) {
 *     // canceled on purpose
 *   } else {
 *     throw err;
 *   }
 * }
 * ```
 */
export class WorkflowOutcomeError extends WorkflowError {
  /** The workflow whose result was awaited. */
  public readonly workflowId: string;
  /** The run, when the handle names one. */
  public readonly runId?: string;

  constructor(
    message: string,
    code: ErrorCode,
    outcome: WorkflowOutcomeDetails,
    details: Record<string, unknown> = {},
    cause?: Error
  ) {
    super(message, code, { ...outcome, ...details });
    this.name = 'WorkflowOutcomeError';
    this.workflowId = outcome.workflowId;
    this.runId = outcome.runId;
    if (cause !== undefined) {
      // `cause` is assigned by OrcherError's constructor, which this subtree
      // does not reach with one.
      (this as { cause?: Error }).cause = cause;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * The workflow failed: its code threw, or the engine failed the run.
 *
 * Code `WORKFLOW_EXECUTION_FAILED`.
 */
export class WorkflowFailedError extends WorkflowOutcomeError {
  /**
   * The failure the server recorded for the run, usually the message of the
   * error the workflow threw.
   */
  public readonly failure: string;

  constructor(outcome: WorkflowOutcomeDetails, failure: string, cause?: Error) {
    super(
      `Workflow ${outcome.workflowId} failed: ${failure}`,
      ErrorCode.WORKFLOW_EXECUTION_FAILED,
      outcome,
      { failure },
      cause
    );
    this.name = 'WorkflowFailedError';
    this.failure = failure;
  }
}

/**
 * The workflow was canceled, for example with `WorkflowHandle.cancel()`.
 *
 * Code `WORKFLOW_CANCELED`.
 */
export class WorkflowCanceledError extends WorkflowOutcomeError {
  constructor(outcome: WorkflowOutcomeDetails, cause?: Error) {
    super(
      `Workflow ${outcome.workflowId} was canceled`,
      ErrorCode.WORKFLOW_CANCELED,
      outcome,
      {},
      cause
    );
    this.name = 'WorkflowCanceledError';
  }
}

/**
 * The workflow was terminated, for example with `WorkflowHandle.terminate()`.
 *
 * Code `WORKFLOW_TERMINATED`.
 */
export class WorkflowTerminatedError extends WorkflowOutcomeError {
  constructor(outcome: WorkflowOutcomeDetails, cause?: Error) {
    super(
      `Workflow ${outcome.workflowId} was terminated`,
      ErrorCode.WORKFLOW_TERMINATED,
      outcome,
      {},
      cause
    );
    this.name = 'WorkflowTerminatedError';
  }
}

/**
 * The workflow ran past its execution timeout (`workflowExecutionTimeout`).
 *
 * Code `WORKFLOW_TIMEOUT`. Not to be confused with `TimeoutError`, which
 * `resultWithTimeout()` throws when the caller stops waiting while the
 * workflow keeps running.
 */
export class WorkflowTimedOutError extends WorkflowOutcomeError {
  constructor(outcome: WorkflowOutcomeDetails, cause?: Error) {
    super(
      `Workflow ${outcome.workflowId} timed out`,
      ErrorCode.WORKFLOW_TIMEOUT,
      outcome,
      {},
      cause
    );
    this.name = 'WorkflowTimedOutError';
  }
}

/**
 * Whether a thrown value is the workflow-suspension control signal.
 *
 * A workflow's code never sees one. A step that has to wait
 * (`ctx.executeTask()`, `ctx.waitForEvent()`, a timer, a session) does not
 * throw: its promise stays pending, and the run goes on in a later
 * activation. So a `try/catch` around a step catches only the step's real
 * failure, and needs no guard:
 *
 * ```ts
 * try {
 *   await ctx.executeTask(chargeCard, input);
 * } catch (e) {
 *   // ...handle a real task failure...
 * }
 * ```
 *
 * Earlier releases threw the signal into the workflow and asked every `catch`
 * to re-throw it. That check is harmless to keep and always false there now.
 * Detection is by error code, so it holds even if the value crossed a
 * boundary and lost its prototype.
 */
export function isWorkflowSuspension(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === ErrorCode.WORKFLOW_SUSPENDED
  );
}

/**
 * Whether `err` is a cancellation request delivered to the workflow: what a wait
 * throws when the workflow is asked to cancel (see
 * `WorkflowContext.isCancelRequested`).
 *
 * Catch it to clean up, then rethrow it to end the workflow as cancelled, or
 * return to end it as completed. Compares the execution code, so it does not
 * depend on which `ErrorCode` a caller imported: the package root exports the
 * transport codes under that name.
 *
 * @example
 * try {
 *   await ctx.executeTask(tasks.ship, order);
 * } catch (e) {
 *   if (isWorkflowCancellation(e)) {
 *     await ctx.executeTask(tasks.refund, order);
 *   }
 *   throw e;
 * }
 */
export function isWorkflowCancellation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === ErrorCode.WORKFLOW_CANCELED
  );
}

/**
 * An error raised during task execution.
 *
 * Covers failures, timeouts, cancellation, missed heartbeats, and exhausted retries.
 */
export class TaskError extends OrchestrationError {
  constructor(message: string, code: ErrorCode, details?: any, severity?: ErrorSeverity) {
    super(message, code, details, severity);
    this.name = 'TaskError';
    Object.setPrototypeOf(this, TaskError.prototype);
  }

  /** The task failed. */
  static executionFailed(reason: string): TaskError {
    return new TaskError(`Task execution failed: ${reason}`, ErrorCode.TASK_EXECUTION_FAILED, {
      reason,
    });
  }

  /** The task exceeded its timeout. */
  static timeout(duration: Duration): TaskError {
    const ms = durationToMillis(duration);
    return new TaskError(`Task execution timed out after ${ms}ms`, ErrorCode.TASK_TIMEOUT, {
      durationMs: ms,
    });
  }

  /** The task was canceled. */
  static canceled(): TaskError {
    return new TaskError('Task was canceled', ErrorCode.TASK_CANCELED);
  }

  /** No heartbeat arrived within the heartbeat timeout. */
  static heartbeatTimeout(duration: Duration): TaskError {
    const ms = durationToMillis(duration);
    return new TaskError(`No heartbeat received within ${ms}ms`, ErrorCode.TASK_HEARTBEAT_TIMEOUT, {
      durationMs: ms,
    });
  }

  /** The task failed on every allowed attempt. */
  static retryLimitExceeded(attempts: number): TaskError {
    return new TaskError(
      `Task failed after ${attempts} retry attempts`,
      ErrorCode.TASK_RETRY_LIMIT_EXCEEDED,
      { attempts }
    );
  }

  /** The task input is invalid. Critical severity. */
  static invalidInput(reason: string): TaskError {
    return new TaskError(
      `Invalid task input: ${reason}`,
      ErrorCode.TASK_INVALID_INPUT,
      { reason },
      ErrorSeverity.CRITICAL
    );
  }

  /** No task with this id exists. Critical severity. */
  static notFound(taskId: string): TaskError {
    return new TaskError(
      `Task '${taskId}' not found`,
      ErrorCode.TASK_NOT_FOUND,
      { taskId },
      ErrorSeverity.CRITICAL
    );
  }
}

/**
 * The provider refused a task's call over its rate limit and asked for a wait,
 * as its `Retry-After` header says.
 *
 * A task running under a rate limit (`rateLimit` on its call's options) that
 * throws it has its limit's key paused for that long, for every task sharing
 * the key, and runs again after the wait. That attempt does not count against
 * its retry policy. A task with no rate limit is retried as its policy says,
 * like any other failure.
 *
 * @example
 * ```typescript
 * const response = await fetch(url, request);
 * if (response.status === 429) {
 *   const seconds = Number(response.headers.get('retry-after') ?? 1);
 *   throw new RateLimitedError(Duration.fromSeconds(seconds), await response.text());
 * }
 * ```
 */
export class RateLimitedError extends TaskError {
  /** How long the provider asked to wait; never negative. */
  readonly retryAfter: Duration;

  constructor(retryAfter: Duration, message = 'Rate limited by the provider') {
    const ms = Math.max(0, durationToMillis(retryAfter, 'retryAfter'));
    super(message, ErrorCode.TASK_EXECUTION_FAILED, { retryAfterMs: ms });
    this.name = 'RateLimited';
    this.retryAfter = Duration.fromMilliseconds(ms);
    Object.setPrototypeOf(this, RateLimitedError.prototype);
  }
}

/**
 * Client operation errors.
 *
 * Re-exported from the transport layer rather than redefined here, so there is
 * a single `ClientError` class and catching it catches what the client throws.
 */
export { ClientError };

/**
 * An error raised by a worker, for example while polling, registering, or
 * shutting down.
 */
export class WorkerError extends OrchestrationError {
  constructor(message: string, code: ErrorCode, details?: any, severity?: ErrorSeverity) {
    super(message, code, details, severity);
    this.name = 'WorkerError';
    Object.setPrototypeOf(this, WorkerError.prototype);
  }

  /** The worker is not running. Critical severity. */
  static notRunning(): WorkerError {
    return new WorkerError(
      'Service is not running',
      ErrorCode.SERVICE_NOT_RUNNING,
      undefined,
      ErrorSeverity.CRITICAL
    );
  }

  /** The worker is already running. Critical severity. */
  static alreadyRunning(): WorkerError {
    return new WorkerError(
      'Service is already running',
      ErrorCode.SERVICE_ALREADY_RUNNING,
      undefined,
      ErrorSeverity.CRITICAL
    );
  }

  /** The worker is shutting down. */
  static shutdown(reason: string): WorkerError {
    return new WorkerError(`Service shutdown: ${reason}`, ErrorCode.SERVICE_SHUTDOWN, {
      reason,
    });
  }

  /** A workflow, task, or other component could not be registered. */
  static registrationFailed(type: string, name: string, reason: string): WorkerError {
    return new WorkerError(
      `Failed to register ${type} '${name}': ${reason}`,
      ErrorCode.SERVICE_REGISTRATION_FAILED,
      { type, name, reason }
    );
  }

  /** A worker failed. */
  static workerFailed(workerId: string, reason: string): WorkerError {
    return new WorkerError(
      `Worker '${workerId}' failed: ${reason}`,
      ErrorCode.SERVICE_WORKER_FAILED,
      { workerId, reason }
    );
  }
}

/**
 * A value could not be serialized or deserialized.
 */
export class SerializationError extends OrchestrationError {
  constructor(message: string, details?: any) {
    super(message, ErrorCode.SERIALIZATION, details);
    this.name = 'SerializationError';
    Object.setPrototypeOf(this, SerializationError.prototype);
  }

  /** A value could not be serialized. */
  static serializationFailed(type: string, reason: string): SerializationError {
    return new SerializationError(`Failed to serialize ${type}: ${reason}`, { type, reason });
  }

  /** A value could not be deserialized. */
  static deserializationFailed(type: string, reason: string): SerializationError {
    return new SerializationError(`Failed to deserialize ${type}: ${reason}`, {
      type,
      reason,
    });
  }
}

/**
 * Invalid or missing configuration. Always critical, so never retried.
 */
export class ConfigurationError extends OrchestrationError {
  constructor(message: string, details?: any) {
    super(message, ErrorCode.CONFIGURATION, details, ErrorSeverity.CRITICAL);
    this.name = 'ConfigurationError';
    Object.setPrototypeOf(this, ConfigurationError.prototype);
  }

  /** A required configuration key is missing. */
  static missingConfiguration(key: string): ConfigurationError {
    return new ConfigurationError(`Missing required configuration: ${key}`, { key });
  }

  /** A configuration value is invalid. */
  static invalidConfiguration(key: string, reason: string): ConfigurationError {
    return new ConfigurationError(`Invalid configuration for '${key}': ${reason}`, {
      key,
      reason,
    });
  }
}

/** Type guard for any Orcher SDK error, transport or execution. */
export function isOrcherError(error: unknown): error is OrcherError {
  return error instanceof OrcherError;
}

/**
 * Type guard for an execution-layer error (workflow, task, worker).
 *
 * Narrower than {@link isOrcherError}, which also matches transport failures.
 */
export function isOrchestrationError(error: unknown): error is OrchestrationError {
  return error instanceof OrchestrationError;
}

/** Type guard for {@link WorkflowError}. */
export function isWorkflowError(error: unknown): error is WorkflowError {
  return error instanceof WorkflowError;
}

/** Type guard for {@link TaskError}. */
export function isTaskError(error: unknown): error is TaskError {
  return error instanceof TaskError;
}

/** Type guard for `ClientError`. */
export function isClientError(error: unknown): error is ClientError {
  return error instanceof ClientError;
}

/** Type guard for {@link WorkerError}. */
export function isWorkerError(error: unknown): error is WorkerError {
  return error instanceof WorkerError;
}

/**
 * Convert any thrown value to an {@link OrcherError}.
 *
 * Orcher errors are returned unchanged; anything else becomes an
 * {@link OrchestrationError} with code `UNKNOWN`.
 *
 * @param error - The error to convert
 * @returns OrcherError instance
 */
export function toOrcherError(error: unknown): OrcherError {
  if (isOrcherError(error)) {
    return error;
  }

  if (error instanceof Error) {
    return new OrchestrationError(error.message, ErrorCode.UNKNOWN, {
      originalError: error.name,
      stack: error.stack,
    });
  }

  if (typeof error === 'string') {
    return new OrchestrationError(error, ErrorCode.UNKNOWN);
  }

  return new OrchestrationError('Unknown error occurred', ErrorCode.UNKNOWN, { error });
}

/**
 * Wrap a function so that anything it throws, or any promise it rejects,
 * surfaces as an {@link OrcherError}.
 *
 * @param fn - The function to wrap
 * @returns Wrapped function that converts errors
 */
export function wrapError<T extends (...args: any[]) => any>(
  fn: T
): (...args: Parameters<T>) => ReturnType<T> {
  return (...args: Parameters<T>) => {
    try {
      const result = fn(...args);
      if (result instanceof Promise) {
        return result.catch((error) => {
          throw toOrcherError(error);
        }) as ReturnType<T>;
      }
      return result;
    } catch (error) {
      throw toOrcherError(error);
    }
  };
}

/** What a failed update names besides its message. */
export interface UpdateFailureDetails {
  /** The workflow the update was sent to. */
  workflowId: string;
  /** The update's name. */
  updateName: string;
  /**
   * The type of error the handler threw, for example its class name.
   * Undefined when it named none or the engine does not pass it on.
   */
  errorType?: string;
}

/**
 * An update whose handler failed while applying it: changes it made before
 * failing may stand. `message` is what the handler said, with nothing in
 * front.
 *
 * Every failed update arrives as this error until the engine tells a refusal
 * apart, and a refusal is an {@link UpdateRejectedError}, a kind of this one.
 * So `instanceof UpdateFailedError` keeps catching refusals after an engine
 * upgrade.
 */
export class UpdateFailedError extends OrchestrationError {
  /** The workflow the update was sent to. */
  readonly workflowId: string;
  /** The update's name. */
  readonly updateName: string;
  /** The type of error the handler threw, when it named one. */
  readonly errorType: string | undefined;

  constructor(
    message: string,
    details: UpdateFailureDetails,
    code: ErrorCode = ErrorCode.UPDATE_FAILED
  ) {
    super(message, code, details);
    this.name = 'UpdateFailedError';
    this.workflowId = details.workflowId;
    this.updateName = details.updateName;
    this.errorType = details.errorType;
  }
}

/**
 * An update the workflow refused before applying it, so nothing changed.
 * Only an engine that tells a refusal apart reports one.
 */
export class UpdateRejectedError extends UpdateFailedError {
  constructor(message: string, details: UpdateFailureDetails) {
    super(message, details, ErrorCode.UPDATE_REJECTED);
    this.name = 'UpdateRejectedError';
  }
}

/** What a failed actor operation names besides its message. */
export interface ActorOperationFailureDetails {
  /** The actor type. */
  actorName: string;
  /** The actor instance. */
  key: string;
  /** The operation called. */
  operation: string;
  /**
   * The type of error the operation threw, for example its class name.
   * Undefined when it named none or the engine does not pass it on.
   */
  errorType?: string;
}

/**
 * An actor operation whose handler failed. `message` is what the operation
 * said, with nothing in front. An operation that timed out or was canceled
 * rejects with its own error.
 */
export class ActorOperationFailedError extends OrchestrationError {
  /** The actor type. */
  readonly actorName: string;
  /** The actor instance. */
  readonly key: string;
  /** The operation called. */
  readonly operation: string;
  /** The type of error the operation threw, when it named one. */
  readonly errorType: string | undefined;

  constructor(message: string, details: ActorOperationFailureDetails) {
    super(message, ErrorCode.ACTOR_OPERATION_FAILED, details);
    this.name = 'ActorOperationFailedError';
    this.actorName = details.actorName;
    this.key = details.key;
    this.operation = details.operation;
    this.errorType = details.errorType;
  }
}
