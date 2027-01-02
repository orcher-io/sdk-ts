/**
 * Option types for the `Client` and `WorkflowHandle`.
 *
 * @module @orcher/sdk
 */

import type { Duration } from '../workflow/types';
import type { RetryPolicy } from '../workflow/types';

/**
 * Options for starting a workflow.
 */
export interface WorkflowStartOptions {
  /**
   * Identifier for the workflow execution, unique within the namespace.
   * A random UUID is generated when omitted, as in the Rust and Python SDKs.
   */
  workflowId?: string;

  /**
   * The workflow type name (typically the function name).
   */
  workflowType: string;

  /**
   * The task queue to use for this workflow. Defaults to `default`.
   */
  taskQueue?: string;

  /**
   * The workflow's input, as a one-element list: `args: [input]`.
   *
   * A workflow takes one input, and only `args[0]` is sent. It reaches the
   * workflow function as its one argument after the context, whatever its type:
   * `args: [[1, 2, 3]]` delivers the array `[1, 2, 3]`. To pass several values,
   * put them in an object. Omit `args` to start the workflow without input.
   */
  args?: unknown[];

  /**
   * Total time allowed for the whole workflow execution.
   *
   * When omitted the workflow runs without an execution deadline: the server
   * only considers a workflow for timeout when this is set.
   */
  workflowExecutionTimeout?: Duration;

  /**
   * Time allowed for a single workflow run.
   */
  workflowRunTimeout?: Duration;

  /**
   * Time allowed to process a single workflow task.
   */
  workflowTaskTimeout?: Duration;

  /**
   * What to do when `workflowId` is already in use in the namespace.
   *
   * A workflow id names at most one open run: starting one whose run is still
   * open rejects with a `WorkflowError` whose code is
   * `WORKFLOW_ALREADY_EXISTS` and whose `details.runId` names that run, under
   * every policy but `TerminateIfRunning`. Unset leaves the rest to the
   * server. Engine 0.9.0 and later then start the id only once, as
   * under `RejectDuplicate`; older engines allow a new run once the previous
   * one has closed.
   */
  workflowIdReusePolicy?: WorkflowIdReusePolicy;

  /**
   * Cron schedule for periodic workflow execution.
   */
  cronSchedule?: string;

  /**
   * Workflow-level retry policy (opt-in).
   *
   * When omitted, a failed workflow is **not** retried. When set, a failed
   * workflow is retried as a fresh run (new run, separate event history) for
   * up to `maxAttempts` runs, the first one included; `maxAttempts: 0` retries
   * without limit, and leaving `maxAttempts` out allows 3. Intervals are in
   * milliseconds.
   */
  retryPolicy?: Partial<RetryPolicy>;

  /**
   * **Not supported yet: passing it throws a `ClientError`.**
   *
   * Reserved for non-indexed metadata attached to the workflow. The wire
   * carries this as `annotations`, but the SDK does not send it yet, and
   * refusing it is better than accepting and silently discarding it.
   *
   * @deprecated Not supported yet; passing it throws.
   */
  memo?: Record<string, unknown>;

  /**
   * **Not supported yet: passing it throws a `ClientError`.**
   *
   * Reserved for indexed metadata to query the workflow by. The wire carries
   * this as `labels`, but the SDK does not send it yet, and refusing it is
   * better than accepting and silently discarding it.
   *
   * @deprecated Not supported yet; passing it throws.
   */
  searchAttributes?: Record<string, unknown>;
}

/**
 * Options for getting a workflow handle.
 */
export interface WorkflowHandleOptions {
  /** The workflow id. */
  workflowId: string;

  /**
   * Run id of a specific workflow run. When omitted, the handle addresses
   * the latest run.
   */
  runId?: string;
}

/**
 * Whether a start may use a workflow id an earlier run already carried.
 *
 * An open run refuses a start under every policy but `TerminateIfRunning`;
 * the policies differ in what they allow once it has closed.
 */
export enum WorkflowIdReusePolicy {
  /**
   * Start once the previous run has closed, however it closed.
   */
  AllowDuplicate = 'ALLOW_DUPLICATE',

  /**
   * Start once the previous run has closed without completing: failed,
   * canceled, terminated or timed out.
   */
  AllowDuplicateFailedOnly = 'ALLOW_DUPLICATE_FAILED_ONLY',

  /**
   * Never start an id a run has carried before.
   */
  RejectDuplicate = 'REJECT_DUPLICATE',

  /**
   * Terminate the open run, if there is one, and start.
   */
  TerminateIfRunning = 'TERMINATE_IF_RUNNING',
}

/**
 * Options for querying a workflow.
 */
export interface QueryOptions {
  /** Query timeout. */
  timeout?: Duration;

  /** Whether a cached result may be returned. */
  useCache?: boolean;
}

/**
 * Options for sending an update with `WorkflowHandle.update`.
 */
export interface WorkflowUpdateOptions {
  /**
   * The id the update is known by, such as the id of the request that asked
   * for it. Absent, the SDK chooses one for the call; every attempt of the
   * call is sent under it either way.
   *
   * A call under the id of an update that is still waiting for its answer on
   * the engine joins that update: the handler runs once, and both calls get
   * its answer. From engine 0.9.0, a call under the id of an update the run
   * already answered gets that first answer, also after the run has ended.
   * Older engines can run the handler again once the update is answered, and
   * before 0.8.0 only calls that reach the same engine join.
   */
  updateId?: string;

  /**
   * Not used: an update waits for its answer as long as the call is open.
   *
   * @deprecated Has no effect. It will be removed in the next major version.
   */
  timeout?: Duration;
}

/**
 * Options for cancelling a workflow.
 */
export interface CancelOptions {
  /**
   * How long the workflow may spend cleaning up after it observes the
   * cancellation, after which the engine terminates it. Absent, there is no
   * limit.
   *
   * Engines from before cancellation cleanup ignore it and end the run as
   * cancelled at once.
   */
  cleanupTimeout?: Duration;
}

/**
 * Options for sending an event to a workflow.
 */
export interface EventOptions {
  /** Event name. */
  name: string;

  /** Event payload. */
  payload?: unknown;

  /** Whether to wait for the workflow to process the event. */
  waitForProcessing?: boolean;
}

/**
 * A namespace, as `client.createNamespace`, `getNamespace` and
 * `listNamespaces` give it.
 */
export interface Namespace {
  /** The namespace's name. */
  name: string;
  /** Its state, as the engine reports it (whether it is deprecated, for one). */
  status: string;
  /** What the namespace is for. */
  description: string;
  /** Who owns it. */
  ownerEmail: string;
  /** How many days a finished workflow's history is kept. */
  retentionDays: number;
  /** When it was created, if the engine says. */
  createdAt?: Date;
  /** When it last changed, if the engine says. */
  updatedAt?: Date;
}

/** What `client.createNamespace` may also set. */
export interface CreateNamespaceOptions {
  description?: string;
  ownerEmail?: string;
}

/** What `client.updateNamespace` changes; what is left out stays as it is. */
export interface UpdateNamespaceOptions {
  description?: string;
  ownerEmail?: string;
  /** Days a finished workflow's history is kept; 0 follows the engine's period. */
  retentionDays?: number;
}
