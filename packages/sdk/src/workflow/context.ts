/**
 * Workflow execution context.
 *
 * This module provides `WorkflowContext`, the interface through which workflow
 * code talks to the Orcher runtime. It covers:
 * - Executing tasks and inline closures
 * - Managing workflow state
 * - Handling timers and delays
 * - Interacting with child workflows
 * - Managing events and queries
 * - Accessing deterministic helpers (random, time)
 * - Workflow metadata and versioning
 *
 * @packageDocumentation
 */

import { durationToMillis } from './types';
import { WorkflowRandom } from './random';
import { WorkflowTime } from './time';
import { EventManager, EventHelpers, type EventWait, type SendEventCommand } from './events';
import { QueryManager, QueryHandler, QueryOptions, QueryHelpers } from './query';
import { ChildWorkflowHandle, ChildWorkflowFailedError } from './child-handle';
import type { TaskReference } from '../di/types';
import { checkPriority } from '../di/priority';
import { TaskCall } from './task-call';
import { ChildWorkflowCall, type ChildCallStart } from './child-call';
import { Duration, ParentClosePolicy } from './types';
import type { RetryPolicy, ChildWorkflowOptions, RestartFreshOptions } from './types';
import { WorkflowError, TASK_FAILED_SENTINEL_KEY } from '../errors';

/**
 * Metadata about the current workflow execution.
 */
export interface WorkflowExecution {
  /** Unique workflow ID */
  workflowId: string;

  /** Unique run ID for this execution attempt */
  runId: string;

  /** Workflow type name, as given to `workflow()` or `@Workflow()` */
  workflowType: string;

  /** Current attempt number (starts at 1) */
  attempt: number;

  /** Namespace this workflow is running in */
  namespace: string;

  /** Task queue this workflow is assigned to */
  taskQueue: string;
}

/**
 * Kinds of command a workflow can emit.
 *
 * The workflow context generates commands and the executor sends them to the
 * engine. Each one describes an action the workflow wants taken.
 */
export enum WorkflowCommandType {
  SCHEDULE_TASK = 'SCHEDULE_TASK',
  START_TIMER = 'START_TIMER',
  CANCEL_TIMER = 'CANCEL_TIMER',
  START_CHILD_WORKFLOW = 'START_CHILD_WORKFLOW',
  CANCEL_CHILD_WORKFLOW = 'CANCEL_CHILD_WORKFLOW',
  RECORD_STEP_RESULT = 'RECORD_STEP_RESULT',
  WAIT_FOR_EVENT = 'WAIT_FOR_EVENT',
  COMPLETE_WORKFLOW = 'COMPLETE_WORKFLOW',
  FAIL_WORKFLOW = 'FAIL_WORKFLOW',
  RESTART_FRESH = 'RESTART_FRESH',
  SEND_EVENT = 'SEND_EVENT',
  /** End the workflow as cancelled: a cancellation request it was told of, not caught. */
  CANCEL_WORKFLOW = 'CANCEL_WORKFLOW',
}

/**
 * The kind of a step the code reached: a task (sessions included), a timer
 * (an event wait's deadline included) or a child workflow. Also `value`, a
 * closure's value read back from history, and `patch`, a `patched` answer by
 * its patch id: not a step, but kept in its place among them.
 */
export type StepKind = 'task' | 'timer' | 'child' | 'value' | 'patch';

/**
 * A step the code reached, by its id: a task's id, a timer's id or a child's
 * workflow id.
 */
export interface ReachedStep {
  id: string;
  kind: StepKind;
  /**
   * What the code called for there: the task type or child workflow type.
   * When the journal already answers the step no command says so, and
   * sdk-core compares this with what the journal recorded: code that now
   * calls other work at a recorded step is not handed that step's outcome.
   */
  workType?: string;
  /** What the code called for there, for a timer: its length. */
  durationMs?: number;
  /** For a `patched` answer: the answer the code got. */
  taken?: boolean;
  /** For a `patched` answer: the number the next step takes. */
  sequence?: number;
}

/**
 * Fields shared by every workflow command.
 */
export interface WorkflowCommand {
  type: WorkflowCommandType;
  sequence: number;
}

/**
 * What scheduling a task gives `executeTask`: its journaled outcome, or its
 * issued command and the wait for it.
 */
type ScheduledTask<O> =
  | { answered: Promise<O> }
  | { command: ScheduleTaskCommand; stepId: string; wait: () => Promise<O> };

/**
 * Per-call overrides when executing a task.
 */
export interface TaskExecuteOptions {
  /** Overall time the task is allowed to take. */
  timeout?: Duration;
  /** Maximum time between heartbeats before the task is considered failed.
   * Omitted, the heartbeat timeout declared on `task({ heartbeatTimeout })`
   * applies; with neither, heartbeat supervision is off. */
  heartbeatTimeout?: Duration;
  /** How long the task may wait in its queue before a worker starts it.
   *
   * Omitted means it waits as long as it needs to. `timeout` covers only the
   * run itself, so the queue wait is limited separately by this option. */
  queueTimeout?: Duration;
  /** Dispatch priority among the queue's waiting tasks; higher starts first.
   * Omitted, the priority declared on `task({ priority })` or
   * `@Task({ priority })` applies; with neither, 0. */
  priority?: number;
  /** The provider rate limit the task runs under, such as a model provider's
   * tokens per minute; omitted, none.
   *
   * The engine starts the task only when `key` has `cost` left, as the
   * namespace settings `rate_limit.<key>.requests_per_minute`,
   * `.tokens_per_minute` and `.max_in_flight` allow. Every task naming the
   * same key shares it, across workflows and workers. The task can correct
   * the cost with `ctx.recordRateLimitUse()` and report the provider's own
   * refusal by throwing a `RateLimitedError`. */
  rateLimit?: RateLimit;
}

/** A provider rate limit a task runs under; see `TaskExecuteOptions.rateLimit`. */
export interface RateLimit {
  /** The limit's key, as the namespace settings name it, such as `"openai"`. */
  key: string;
  /** What the task is expected to use: tokens for a tokens-per-minute limit.
   * 0 counts as 1. */
  cost: number;
}

/**
 * Schedule task command
 */
export interface ScheduleTaskCommand extends WorkflowCommand {
  type: WorkflowCommandType.SCHEDULE_TASK;
  taskId: string;
  taskType: string;
  taskQueue: string;
  input: any;
  /** Overall task timeout, in milliseconds. */
  timeout?: number;
  /** Maximum time between heartbeats before the task is considered failed, in
   * milliseconds. Omitted means no heartbeat supervision. */
  heartbeatTimeoutMs?: number;
  /** How long the task may wait in its queue before a worker starts it, in
   * milliseconds. Omitted means no queue limit. */
  queueTimeoutMs?: number;
  /** Dispatch priority; higher starts first. Omitted means 0. */
  priority?: number;
  /** The provider rate limit the task runs under; omitted, none. */
  rateLimit?: RateLimit;
  /** Headers sent with the task: each name with its value, JSON-encoded.
   * Omitted, none. */
  headers?: Record<string, string>;
  /** How the task is retried: the call's own policy, else the task's
   * declared one. Omitted, the engine's default. */
  retryPolicy?: Partial<RetryPolicy>;
}

/**
 * Start timer command
 */
export interface StartTimerCommand extends WorkflowCommand {
  type: WorkflowCommandType.START_TIMER;
  timerId: string;
  durationMs: number;
}

/**
 * Start child workflow command
 */
export interface StartChildWorkflowCommand extends WorkflowCommand {
  type: WorkflowCommandType.START_CHILD_WORKFLOW;
  workflowId: string;
  workflowType: string;
  taskQueue: string;
  input: any;
  /** Execution timeout, in milliseconds */
  timeout?: number;
  parentClosePolicy?: ParentClosePolicy;
  /** How the child is retried; unset sends no policy */
  retryPolicy?: Partial<RetryPolicy>;
}

/**
 * Cancel child workflow command
 */
export interface CancelChildWorkflowCommand extends WorkflowCommand {
  type: WorkflowCommandType.CANCEL_CHILD_WORKFLOW;
  workflowId: string;
}

/**
 * Kind of step recorded in the journal.
 *
 * The values match the `StepType` enum in the Orcher protos.
 */
export enum StepType {
  UNSPECIFIED = 0,
  TASK = 1,
  CLOSURE = 2,
  CHILD_WORKFLOW = 3,
  SIDE_EFFECT = 4,
}

/**
 * Record step result command (for inline closures and tasks)
 */
export interface RecordStepResultCommand extends WorkflowCommand {
  type: WorkflowCommandType.RECORD_STEP_RESULT;
  stepName: string;
  stepType: StepType;
  result: any;
}

// The canonical RetryPolicy lives in ./types. It is re-exported here because the
// package also exposes it as `ContextRetryPolicy`.
export type { RetryPolicy };

// One enum for the policy, defined beside the other workflow types. Two
// enums under one name were not assignable to each other, so the one the
// package root exported could not be passed to the context's child workflow
// calls.
export { ParentClosePolicy };
// The option types are defined beside it, for the same reason: the package
// root exported its own copies, which did not match what these calls take.
export type { ChildWorkflowOptions, RestartFreshOptions };

/**
 * Restart fresh command
 *
 * Restart the workflow with a fresh execution history.
 * See `ctx.restartFresh()` for the API that emits this command.
 */
export interface RestartFreshCommand extends WorkflowCommand {
  type: WorkflowCommandType.RESTART_FRESH;
  /** New workflow type (if migrating to a new version) */
  workflowType?: string;
  /** New input for the restarted workflow */
  input: any;
  /** New task queue (if changing routing) */
  taskQueue?: string;
  /** New execution timeout, in milliseconds */
  timeout?: number;
  /** Retry policy for the new execution; unset keeps the current one */
  retryPolicy?: Partial<RetryPolicy>;
}

/**
 * Internal state maintained by the workflow context.
 */
interface ContextState {
  /** Whether the workflow is currently replaying from history */
  replaying: boolean;

  /**
   * The one step counter. Task, timer, child, closure and session ids are
   * derived from it, and each step takes exactly one number whether it is
   * issued or read back from the journal, so an id depends only on the step's
   * place in the code. Waits for events are not engine steps and take none.
   */
  sequence: number;

  /** Commands generated by the workflow (to be sent to executor) */
  commands: WorkflowCommand[];

  /** Workflow state storage (key-value pairs) */
  workflowState: Map<string, any>;

  /** Pending task results (for replay) */
  pendingTaskResults: Map<string, any>;

  /** Step type mapping (to track inline closures) */
  stepTypeMap: Map<string, string>;

  /** Cached workflow input (for restart_fresh) */
  cachedInput?: any;

  /** Whether restart_fresh has been called (terminal command) */
  restartFreshCalled: boolean;

  /** Fired timers (timer ID -> fire time) */
  firedTimers: Map<string, number>;

  /** Event buffer (event name -> payloads) */
  eventBuffer: Map<string, any[]>;

  /** Query handlers (query name -> handler function) */
  queryHandlers: Map<string, () => any>;

  /** Child workflow handles (workflow ID -> handle) */
  childWorkflows: Map<string, ChildWorkflowHandle<any>>;

  /** Task queue override for session routing (consumed after each executeTask call) */
  taskQueueOverride?: string;
}

/**
 * Signature of a task function.
 */
export type TaskFunction<I = any, O = any> = (ctx: any, input: I) => Promise<O>;

/**
 * The context passed as the first argument to every workflow.
 *
 * It is the workflow's API to the Orcher runtime and its durable operations.
 *
 * ## Key Features
 *
 * - **Execution**: `executeTask()` for registered tasks, `execute()` for inline closures
 * - **Deterministic helpers**: `random` and `time` for values that must not change on replay
 * - **State**: `setState()` and `getState()`
 * - **Timers**: `sleep()` and `sleepWithId()` for durable delays
 * - **Events and queries**: `waitForEvent()` and `registerQueryHandler()`
 * - **Child workflows**: `executeChildWorkflow()` and `startChildWorkflow()`
 * - **Metadata**: workflow ID, run ID, attempt, version label, and so on
 *
 * @example
 * Basic workflow:
 * ```typescript
 * import { workflow, WorkflowContext } from '@orcher/sdk';
 *
 * export const orderWorkflow = workflow({
 *   name: 'order-workflow',
 *   run: async (ctx: WorkflowContext, order: Order) => {
 *     // Registered task, created with task() or @Task()
 *     const payment = await ctx.executeTask(chargePayment, order);
 *
 *     // Inline closure, journaled under the step name
 *     const user = await ctx.execute('fetch_user', async () => {
 *       const response = await fetch(`/api/users/${order.userId}`);
 *       return response.json();
 *     });
 *
 *     // Deterministic helpers
 *     const confirmationId = ctx.random.uuid();
 *     const orderTime = ctx.time.now();
 *
 *     return {
 *       orderId: order.id,
 *       chargeId: payment.chargeId,
 *       confirmationId,
 *       orderTime: orderTime.toISOString(),
 *     };
 *   },
 * });
 * ```
 */
export class WorkflowContext {
  /** Workflow execution metadata */
  private readonly execution: WorkflowExecution;

  /** Workflow version string */

  /** Deterministic random helper (property access) */
  private _random: WorkflowRandom;
  /**
   * The run's history lineage, for a run the engine bound to the kernel's
   * step-id scheme: its calls are named the kernel's way and its children
   * without an id from the lineage. Unset for a run under this SDK's own
   * scheme.
   */
  private kernelLineage?: string;

  /** The workflow's clock, read from the journal (property access) */
  private readonly _time: WorkflowTime;

  /** Event manager for handling workflow events */
  private readonly eventManager: EventManager;

  /** Query manager for handling workflow queries */
  private readonly queryManager: QueryManager;
  private readonly updateHandlers = new Map<string, (input: any) => unknown>();

  /** Internal context state */
  private readonly state: ContextState;

  /**
   * Whether a suspension was requested during this activation.
   *
   * A step that has to wait hands the workflow code a promise that never
   * settles, and sets this. Nothing is thrown into the workflow's code, so no
   * `catch` or `finally` of its own runs because a step is waiting. The
   * executor ends the activation once the code has nothing left to run. See
   * `suspend()`.
   */
  private suspensionRequested = false;

  /** Why the most recent suspension was requested. */
  private suspensionWhy = '';

  /** Resolved when a step first has to wait in this activation. */
  private suspendedSignal!: () => void;
  private suspended = new Promise<void>((resolve) => {
    this.suspendedSignal = resolve;
  });

  /**
   * The waits of a run the worker holds between activations ("live runs"),
   * each resolved to look again for its outcome when a continuation brings
   * new ones; unset for a run replayed from the start on every activation.
   * See `holdBetweenActivations`.
   */
  private parked?: Array<() => void>;

  /**
   * Counts what the code has done this activation: every step reached,
   * command issued and wait begun. The executor reads it to tell when the
   * code has stopped.
   */
  private progress = 0;

  /** Pending-operation ids from the most recent suspension request. */
  private suspensionOps: string[] = [];

  /**
   * Create a workflow context. The SDK creates it; workflows receive it as
   * their first parameter.
   *
   * Workflows have no access to the DI container, by design:
   * - Tasks run on task workers, which do have DI support
   * - Workflows only emit SCHEDULE_TASK commands and suspend
   * - This keeps workflows deterministic and lets task workers scale separately
   *
   * @param execution - Workflow execution metadata
   * @param replaying - Whether the workflow is replaying from history
   * @param startTimeMs - Workflow start time in milliseconds
   *
   * @internal
   */
  constructor(
    execution: WorkflowExecution,
    replaying: boolean = false,
    startTimeMs: number = Date.now()
  ) {
    this.execution = execution;
    this._random = new WorkflowRandom(execution.workflowId);
    this._time = new WorkflowTime(startTimeMs);
    this.eventManager = new EventManager();
    this.queryManager = new QueryManager();

    this.state = {
      replaying,
      sequence: 0,
      commands: [],
      workflowState: new Map(),
      pendingTaskResults: new Map(),
      stepTypeMap: new Map(),
      firedTimers: new Map(),
      eventBuffer: new Map(),
      queryHandlers: new Map(),
      childWorkflows: new Map(),
      restartFreshCalled: false,
    };

    // Register automatic queries for observability
    this.registerAutomaticQueries();
  }

  // ============================================================================
  // Deterministic Helpers (Property Access)
  // ============================================================================

  /**
   * Get the deterministic random helper
   *
   * Provides access to deterministic random operations. All random values are
   * seeded by the workflow ID and an auto-incrementing counter, ensuring the
   * same sequence of "random" values across replays.
   *
   * **Note**: This is a property, not a method. Use `ctx.random.uuid()`, not `ctx.random().uuid()`.
   *
   * @returns WorkflowRandom helper instance
   *
   * @example
   * Generate deterministic UUIDs:
   * ```typescript
   * const orderId = `ORD-${ctx.random.uuid()}`;
   * const confirmationId = `CONF-${ctx.random.uuid()}`;
   * ```
   *
   * @example
   * Random selection:
   * ```typescript
   * const warehouse = ctx.random.choose(['east', 'west', 'central']);
   * const delay = ctx.random.randomRange(1, 10);
   * ```
   */
  get random(): WorkflowRandom {
    return this._random;
  }

  /**
   * Get the deterministic time helper
   *
   * The workflow's clock, read from its journal: it starts when the engine
   * journaled the workflow's start and moves to when each task result, fired
   * timer, child outcome or event the workflow receives was journaled. A
   * replay reads the same time at each point in the code as the run it
   * replays.
   *
   * **Note**: This is a property, not a method. Use `ctx.time.now()`, not `ctx.time().now()`.
   *
   * @returns WorkflowTime helper instance
   *
   * @example
   * Stamp a record with the workflow's time:
   * ```typescript
   * const orderTime = ctx.time.now();
   * await ctx.executeTask(orderTasks.saveOrder, { ...order, createdAt: orderTime.toISOString() });
   * ```
   *
   * @example
   * Branch on how long the workflow has run:
   * ```typescript
   * if (ctx.time.elapsedSecs() > 300) {
   *   await ctx.executeTask(orderTasks.escalate, order);
   * }
   * ```
   */
  get time(): WorkflowTime {
    return this._time;
  }

  // ============================================================================
  // Execution APIs
  // ============================================================================

  /**
   * Execute a registered task, journaling its result.
   *
   * The task runs on a task worker, not inside the workflow. The first time
   * this is reached, the workflow schedules the task and suspends. When the
   * task completes, the workflow is replayed and this call returns the
   * journaled result. Tasks defined with `@Task()` have their dependencies
   * injected from the DI container on the task worker.
   *
   * @param taskRef - A `TaskReference`, from `task()` or `createTaskRefs()` on a `@Tasks()` class
   * @param input - Input data for the task
   * @param options - Per-call timeout overrides
   * @returns Promise resolving to the task result
   *
   * @throws {Error} If `taskRef` is not a `TaskReference`
   * @throws {WorkflowError} If the task failed terminally (after its retries)
   *
   * @example
   * With a reference from `createTaskRefs()`:
   * ```typescript
   * // paymentTasks = createTaskRefs(PaymentTasks)
   * const payment = await ctx.executeTask(paymentTasks.chargeCard, {
   *   amount: order.total,
   *   token: paymentToken,
   * });
   * ```
   *
   * @example
   * With a reference from `task()`, and this call's own options chained on it:
   * ```typescript
   * const payment = await ctx
   *   .executeTask(chargePayment, order)
   *   .timeout(Duration.fromSeconds(30))
   *   .priority(9);
   * ```
   */
  executeTask<I, O>(taskRef: TaskReference<I, O>, input: I): TaskCall<O>;
  /**
   * @deprecated Chain the options on the call instead:
   * `ctx.executeTask(task, input).timeout(...).priority(...).rateLimit(...)`.
   */
  executeTask<I, O>(
    taskRef: TaskReference<I, O>,
    input: I,
    options: TaskExecuteOptions | undefined
  ): TaskCall<O>;
  executeTask<I, O>(
    taskRef: TaskReference<I, O>,
    input: I,
    options?: TaskExecuteOptions
  ): TaskCall<O> {
    // Everything up to the command runs now, as the call is made, so the
    // call takes its step number in the order the code makes calls. The
    // chained options then amend the command, which is not sent before the
    // workflow next waits.
    let scheduled: ScheduledTask<O>;
    try {
      scheduled = this.scheduleTask(taskRef, input, options);
    } catch (error) {
      return new TaskCall<O>(Promise.reject(error));
    }
    if ('answered' in scheduled) {
      return new TaskCall(scheduled.answered);
    }
    const { command, stepId, wait } = scheduled;
    return new TaskCall<O>(undefined, command, wait, () => {
      // Neither issued nor reached: the code replays the same refusal at
      // the same step, so the step stays unused in the journal.
      const at = this.state.commands.indexOf(command);
      if (at >= 0) {
        this.state.commands.splice(at, 1);
      }
      const reached = this.reachedSteps.findIndex((step) => step.id === stepId);
      if (reached >= 0) {
        this.reachedSteps.splice(reached, 1);
      }
      this.state.stepTypeMap.delete(stepId);
    });
  }

  private scheduleTask<I, O>(
    taskRef: TaskReference<I, O>,
    input: I,
    options: TaskExecuteOptions | undefined
  ): ScheduledTask<O> {
    // A TaskReference has taskName, handlerClass and methodName properties.
    if (
      typeof taskRef !== 'object' ||
      taskRef === null ||
      !('taskName' in taskRef) ||
      !('handlerClass' in taskRef) ||
      !('methodName' in taskRef)
    ) {
      throw new Error(
        'executeTask requires a TaskReference. Use @Task() decorator to create TaskReferences.'
      );
    }

    const taskName = taskRef.taskName;

    // The task ID is deterministic across replays. The task name prefix makes
    // the journal easier to read. It takes one number on every path, cached or
    // not, so the ids of the steps after it do not depend on whether it had
    // already completed.
    const sequence = this.nextSequence();
    const taskId = this.stepIdFor('task', sequence, `${taskName}_${sequence}`);
    this.reachStep(taskId, 'task', { workType: taskName });
    this.cancellationFor(taskId);

    // A journaled result means the task already ran: return it instead of
    // scheduling the task again. This is what makes the task durable.
    // pendingTaskResults is checked regardless of the replaying flag, because
    // results can be injected during execution as well as on replay.
    if (this.state.pendingTaskResults.has(taskId)) {
      const receive = (): O => {
        this.observe(taskId);
        const cached = this.state.pendingTaskResults.get(taskId);
        // A terminal task failure from the engine arrives as a sentinel value. Decode it
        // and throw a catchable error instead of returning it as a success value.
        throwIfTaskFailed(taskName, cached, 'Task failed');
        return cached as O;
      };
      // Received in its turn: see `releasedThrough`.
      const turn = this.turn(this.resolvedOrder.get(taskId));
      return { answered: turn ? turn.then(receive) : Promise.resolve(receive()) };
    }

    // No result yet: schedule the task. Tasks never run inline in a workflow,
    // the same model as the other Orcher SDKs:
    // - The workflow emits SCHEDULE_TASK and suspends
    // - Task workers poll for scheduled tasks and execute them
    // - Task results come back and resume the workflow
    //
    // This means:
    // - Task workers scale independently of workflow workers
    // - Every task has a real TaskScheduled journal entry
    // - Workflows stay deterministic, with no DI access
    const command: ScheduleTaskCommand = {
      type: WorkflowCommandType.SCHEDULE_TASK,
      sequence,
      taskId,
      taskType: taskName,
      taskQueue: this.state.taskQueueOverride ?? this.execution.taskQueue,
      input,
    };

    // Timeout precedence: this call's option, then the timeout declared on the
    // task (`@Task({ timeout })` or `task({ timeout })`), then the scheduler
    // default. The heartbeat timeout takes the same precedence, without a
    // default: undeclared, heartbeat supervision is off. The queue timeout
    // comes from this call only.
    if (options?.timeout !== undefined) {
      command.timeout = durationToMillis(options.timeout, 'timeout');
    } else if (taskRef.timeout !== undefined) {
      command.timeout = durationToMillis(taskRef.timeout, 'timeout');
    }
    if (options?.heartbeatTimeout !== undefined) {
      command.heartbeatTimeoutMs = durationToMillis(options.heartbeatTimeout, 'heartbeatTimeout');
    } else if (taskRef.heartbeatTimeout !== undefined) {
      command.heartbeatTimeoutMs = durationToMillis(taskRef.heartbeatTimeout, 'heartbeatTimeout');
    }
    if (options?.queueTimeout !== undefined) {
      command.queueTimeoutMs = durationToMillis(options.queueTimeout, 'queueTimeout');
    }
    // Priority takes the same precedence as the timeouts, then 0.
    const priority = checkPriority(options?.priority ?? taskRef.priority);
    if (priority !== undefined) {
      command.priority = priority;
    }
    const rateLimit = checkRateLimit(options?.rateLimit);
    if (rateLimit !== undefined) {
      command.rateLimit = rateLimit;
    }

    // Send the task's declared retry policy to the engine. Tasks that declare none use the
    // engine default.
    if (taskRef.retryPolicy) {
      // TaskReference carries the DI RetryPolicy type; it is structurally compatible with the
      // workflow RetryPolicy the command expects (worker.ts normalizes the fields defensively).
      command.retryPolicy = taskRef.retryPolicy;
    }

    // A session's queue override applies to one task only.
    this.state.taskQueueOverride = undefined;

    this.addCommand(command);

    this.state.stepTypeMap.set(taskId, 'task');

    // Wait until a task worker has run the task: this call does not return
    // in this activation. The executor then:
    // 1. Includes the SCHEDULE_TASK command in the ExecutionResult
    // 2. Marks the execution as suspended, not failed
    // 3. The engine journals TaskScheduled and dispatches to the task queue
    // 4. When the task completes, the workflow resumes with the cached result
    // The wait begins in the microtask after the call (see TaskCall), so
    // options chained on it amend the command first, and a refused one
    // withdraws it before the run is held for it.
    return {
      command,
      stepId: taskId,
      wait: () =>
        this.waitFor(`Waiting for task: ${taskName}`, [taskId], taskId, () => {
          this.observe(taskId);
          const cached = this.state.pendingTaskResults.get(taskId);
          throwIfTaskFailed(taskName, cached, 'Task failed');
          return cached as O;
        }),
    };
  }

  // ============================================================================
  // Session Management
  // ============================================================================

  /**
   * Create a worker session that pins all subsequent tasks to a single worker.
   *
   * This schedules an internal `__orcher_create_session` task on the workflow's
   * normal queue. A worker picks it up, acquires a session slot, and returns
   * its unique queue name. The returned {@link SessionContext} routes tasks
   * run through it to that worker-specific queue.
   *
   * **Replay safety**: task IDs are derived from the step sequence. On replay,
   * the session queue name comes from the journal and the session is not recreated.
   *
   * @param options - Session configuration options
   * @returns Promise resolving to a SessionContext for pinned task execution
   *
   * @example
   * ```typescript
   * const session = await ctx.createSession({
   *   creationTimeout: Duration.fromSeconds(30),
   *   executionTimeout: Duration.fromMinutes(10),
   * });
   *
   * const model = await session.executeTask(loadModel, { name: 'bert-base' });
   * const result = await session.executeTask(runInference, { data });
   * session.complete();
   * ```
   */
  async createSession(
    options?: import('./session').SessionOptions
  ): Promise<import('./session').SessionContext> {
    const {
      SESSION_CREATE_TASK,
      SessionContext: SessionCtx,
      SessionState,
    } = await import('./session');

    const opts = {
      creationTimeout: durationToMillis(
        options?.creationTimeout ?? Duration.fromSeconds(30),
        'creationTimeout'
      ),
      executionTimeout: durationToMillis(
        options?.executionTimeout ?? Duration.fromMinutes(10),
        'executionTimeout'
      ),
    };

    // One number on every path, cached or not, like every other step.
    const sequence = this.nextSequence();
    const sessionId = `session_${sequence}`;
    const taskId = this.stepIdFor('task', sequence, `${SESSION_CREATE_TASK}_${sequence}`);
    this.reachStep(taskId, 'task', { workType: SESSION_CREATE_TASK });
    this.cancellationFor(taskId);

    // On replay, the journaled session creation result is a serialized SessionInfo.
    const opened = () => {
      this.observe(taskId);
      const cached = this.state.pendingTaskResults.get(taskId);
      // A creation that failed (no worker had a free slot in time, say)
      // arrives as a task failure: raise it rather than open a session with
      // no queue.
      throwIfTaskFailed(SESSION_CREATE_TASK, cached, 'Session creation failed');
      return new SessionCtx(this, {
        session_id: cached.session_id ?? sessionId,
        session_queue: cached.session_queue,
        worker_identity: cached.worker_identity ?? '',
        state: SessionState.OPEN,
      });
    };
    if (this.state.pendingTaskResults.has(taskId)) {
      const turn = this.turn(this.resolvedOrder.get(taskId));
      return turn ? turn.then(opened) : opened();
    }

    // No journaled result: schedule the session creation task.
    const inputData = {
      session_id: sessionId,
      creation_timeout_ms: opts.creationTimeout,
      execution_timeout_ms: opts.executionTimeout,
    };

    const command: ScheduleTaskCommand = {
      type: WorkflowCommandType.SCHEDULE_TASK,
      sequence,
      taskId,
      taskType: SESSION_CREATE_TASK,
      taskQueue: this.execution.taskQueue,
      input: inputData,
    };

    this.addCommand(command);
    this.state.stepTypeMap.set(taskId, 'task');

    return this.waitFor(`Creating session '${sessionId}'`, [taskId], taskId, opened);
  }

  /**
   * Execute an inline closure and journal its result.
   *
   * The closure runs inside the workflow worker. Its result is recorded under
   * `stepName`, and on replay the recorded result is returned without running
   * the closure again. Use it for small operations (HTTP calls, database
   * queries) that do not warrant a registered task. A closure that throws is
   * not recorded.
   *
   * @param stepName - Unique name for this operation, used as the journal key
   * @param closure - Async function to execute
   * @returns Promise resolving to the closure result
   *
   * @example
   * HTTP call:
   * ```typescript
   * const user = await ctx.execute('fetch_user', async () => {
   *   const response = await fetch(`/api/users/${userId}`);
   *   return response.json();
   * });
   * ```
   *
   * @example
   * Database query:
   * ```typescript
   * const orders = await ctx.execute('query_orders', async () => {
   *   return db.query('SELECT * FROM orders WHERE user_id = ?', [userId]);
   * });
   * ```
   */
  async execute<T>(stepName: string, closure: () => Promise<T>): Promise<T> {
    if (!stepName || stepName.trim().length === 0) {
      throw new Error('execute() requires a non-empty step name');
    }

    // The step id is the name and a number from the step counter, taken on
    // every path, cached or not. Taking it only when the closure runs would
    // shift the id of every later step once the closure's result was in the
    // journal, and two runs of one name (a loop) would share one result.
    const sequence = this.nextSequence();
    const stepId = this.stepIdFor('value', sequence, `${stepName}_${sequence}`);

    // A journaled result means the closure already ran. It is read back, not
    // waited for: the clock stays where the first run had it.
    if (this.state.pendingTaskResults.has(stepId)) {
      this.received(stepId);
      // Sent in its place, satisfied, so a later `patched` call is placed
      // after it.
      this.reachStep(stepId, 'value');
      const cached = this.state.pendingTaskResults.get(stepId);
      throwIfTaskFailed(stepName, cached, 'Step failed');
      return cached as T;
    }

    if (this.verifying) {
      // A release check replays the code and runs nothing: a closure whose
      // value the history does not record waits here instead, issuing
      // nothing.
      return this.suspend(`Closure '${stepName}' is not run when verifying a release`, []);
    }

    this.valuesRun.add(stepId);
    // Run the closure and record its result for journaling. The run is held
    // until it settles: a closure beside a step that suspends (in a
    // `Promise.all`, say) is still running when the workflow suspends, and the
    // executor waits for it so its result goes out with this activation
    // instead of being lost and the closure run again on the next one.
    const run = (async () => {
      const result = await closure();
      // StepType.CLOSURE (2): an inline closure, not a registered task.
      const command: RecordStepResultCommand = {
        type: WorkflowCommandType.RECORD_STEP_RESULT,
        sequence,
        stepName: stepId,
        stepType: StepType.CLOSURE,
        result,
      };
      this.addCommand(command);
      this.state.stepTypeMap.set(stepId, 'closure');
      // Its result goes to the engine with the activation's answer, and
      // ahead of it now, where the engine records it at once, so a crash
      // later in the activation does not run the closure again.
      this.stepFinished?.(this);
      return result;
    })();
    this.runningClosures.add(run);
    const forget = () => {
      this.runningClosures.delete(run);
    };
    run.then(forget, forget);
    return run;
  }

  /**
   * Waits until every closure started in this activation has settled, so the
   * results of those that succeeded are among the commands taken next.
   *
   * @internal Used by the executor before it takes the activation's commands.
   */
  async closuresSettled(): Promise<void> {
    while (this.runningClosures.size > 0) {
      await Promise.allSettled([...this.runningClosures]);
    }
  }

  /** Closures started in this activation that have not settled yet. */
  private readonly runningClosures = new Set<Promise<unknown>>();

  /** Told when a closure finishes, to hand its result over at once. */
  private stepFinished?: (ctx: WorkflowContext) => void;

  /**
   * Have `hook` told whenever a closure finishes, with this context: the
   * worker hands the calls made so far to the worker host then, so the
   * engine records the closure's result before the activation ends.
   *
   * @internal Set by the worker.
   */
  onStepFinished(hook: (ctx: WorkflowContext) => void): void {
    this.stepFinished = hook;
  }

  // ============================================================================
  // Timers
  // ============================================================================

  /**
   * Wait for a durable timer to fire.
   *
   * The timer is held by the engine, so it survives worker restarts. The
   * workflow suspends and resumes when the timer fires.
   *
   * @param duration - How long to wait, as a `Duration`
   * @returns Promise that resolves when timer fires
   *
   * @example
   * Wait 5 minutes:
   * ```typescript
   * await ctx.sleep(Duration.fromMinutes(5));
   * ```
   *
   * @example
   * Delayed processing:
   * ```typescript
   * await ctx.executeTask(sendConfirmation, order);
   * await ctx.sleep(Duration.fromHours(1));
   * await ctx.executeTask(sendFollowUp, order);
   * ```
   */
  async sleep(duration: Duration): Promise<void> {
    // Derive a deterministic id from the step sequence (timer_{sequence}), so it
    // is stable across replays and correlates to the engine's fired-timer event.
    const sequence = this.nextSequence();
    return this.emitTimer(
      this.stepIdFor('timer', sequence, `timer_${sequence}`),
      sequence,
      durationToMillis(duration, 'duration')
    );
  }

  /**
   * Sleep using a specific, stable timer ID (e.g. to address it for cancellation).
   *
   * Like `sleep()` but with an explicit ID. Prefer `sleep()` unless you need a
   * known ID.
   *
   * @param timerId - Unique timer ID
   * @param duration - How long to wait, as a `Duration`
   * @returns Promise that resolves when the timer fires
   *
   * @example
   * ```typescript
   * await ctx.sleepWithId('approval_timeout', Duration.fromHours(24));
   * ```
   */
  async sleepWithId(timerId: string, duration: Duration): Promise<void> {
    if (!timerId || timerId.trim().length === 0) {
      throw new Error('sleepWithId() requires a non-empty timer ID');
    }
    const durationMs = durationToMillis(duration, 'duration');
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      throw new Error('sleepWithId() requires a non-negative duration');
    }
    const sequence = this.nextSequence();
    // Under the kernel's step-id scheme the kernel names the timer, not the id
    // given.
    return this.emitTimer(this.stepIdFor('timer', sequence, timerId), sequence, durationMs);
  }

  /** Waits issued per event name in this activation, for deadline timer ids. */
  private readonly eventTimeoutWaits = new Map<string, number>();

  /**
   * The deadline timer id for the next `waitForEventWithTimeout(eventName)`
   * in this activation: `event_timeout_<name>_<n>`, n counting waits on that
   * name from 1. Deterministic across replays because every activation
   * issues the same waits in the same order.
   */
  private eventTimeoutTimerId(eventName: string): string {
    const n = (this.eventTimeoutWaits.get(eventName) ?? 0) + 1;
    this.eventTimeoutWaits.set(eventName, n);
    return `event_timeout_${eventName}_${n}`;
  }

  /**
   * Emit a StartTimer command and suspend until the timer fires, or return
   * immediately on replay once the worker has injected the fired-timer marker
   * under `timer:{id}`. Callers consume the sequence unconditionally, before
   * this check, so IDs stay in lockstep across replays.
   */
  private emitTimer(timerId: string, sequence: number, durationMs: number): void | Promise<void> {
    this.reachStep(timerId, 'timer', { durationMs });
    this.cancellationFor(`timer:${timerId}`);
    if (this.state.pendingTaskResults.has(`timer:${timerId}`)) {
      // The timer has already fired: the code is told in its turn.
      const turn = this.turn(this.resolvedOrder.get(`timer:${timerId}`));
      if (turn) {
        return turn.then(() => this.observe(`timer:${timerId}`));
      }
      this.observe(`timer:${timerId}`);
      return;
    }
    const command: StartTimerCommand = {
      type: WorkflowCommandType.START_TIMER,
      sequence,
      timerId,
      durationMs,
    };
    this.addCommand(command);
    return this.waitFor(`Waiting for timer: ${timerId}`, [timerId], `timer:${timerId}`, () =>
      this.observe(`timer:${timerId}`)
    );
  }

  // ============================================================================
  // Child Workflows
  // ============================================================================

  /**
   * Execute a child workflow and wait for its result.
   *
   * Equivalent to `startChildWorkflow()` followed by `handle.result()`.
   * The parent suspends until the child completes.
   *
   * Child workflows run independently but are linked to the parent. What
   * happens to the child when the parent closes is set by
   * `parentClosePolicy`, which defaults to `ParentClosePolicy.REQUEST_CANCEL`.
   *
   * @param workflowName - Registered name of the child workflow
   * @param input - Input data to pass to the child workflow
   * @param options - Optional child workflow configuration
   * @returns Promise that resolves with the child workflow result
   *
   * @throws {ChildWorkflowFailedError} If the child workflow failed
   *
   * @example
   * ```typescript
   * import { workflow, WorkflowContext } from '@orcher/sdk';
   *
   * export const orderWorkflow = workflow({
   *   name: 'order-workflow',
   *   run: async (ctx: WorkflowContext, order: Order) => {
   *     const payment = await ctx.executeChildWorkflow<PaymentResult>('process-payment', {
   *       orderId: order.id,
   *       amount: order.total,
   *     });
   *     return payment;
   *   },
   * });
   * ```
   *
   * @example
   * With options:
   * ```typescript
   * const result = await ctx.executeChildWorkflow('process-payment', paymentData, {
   *   workflowId: `payment-${orderId}`,
   *   timeout: Duration.fromMinutes(5),
   *   parentClosePolicy: ParentClosePolicy.REQUEST_CANCEL,
   * });
   * ```
   */
  executeChildWorkflow<T = any>(
    workflowName: string,
    input: any,
    /** @deprecated Chain the options on the call: `.workflowId(..)`, `.taskQueue(..)`, ... */
    options?: ChildWorkflowOptions
  ): ChildWorkflowCall<T> {
    let child: ChildStarted;
    try {
      child = this.beginChild(workflowName, input, options);
    } catch (error) {
      return new ChildWorkflowCall<T>(undefined, () => undefined as T, error);
    }
    // The child's result from the shared cache, or a suspension until it
    // completes, under the id it has once its options are set. The handle
    // path uses the same resolver.
    return new ChildWorkflowCall<T>(child.start, () =>
      this.resolveChildWorkflowResult<T>(child.workflowType, child.workflowId)
    );
  }

  /**
   * Start a child: take its number, reach its step and issue its command,
   * unless the journal already has its outcome. A call's chained options
   * change the command, or the id, before the call is awaited.
   */
  private beginChild(
    workflowName: string,
    input: any,
    options: ChildWorkflowOptions | undefined
  ): ChildStarted {
    const workflowType = this.getWorkflowName(workflowName);
    // Derive a deterministic ID from the step sequence (child_{sequence}), like
    // executeTask and the Rust and Python SDKs. The sequence is consumed
    // unconditionally, before the cache check, so it stays in lockstep across
    // replays whether or not the child has completed. The ID round-trips: the
    // engine echoes it back for correlation. A chosen workflowId overrides it,
    // to address the child by a known ID; the sequence is still consumed so
    // ordering stays stable.
    const sequence = this.nextSequence();
    const child: ChildStarted = {
      workflowType,
      workflowId: options?.workflowId || this.defaultChildId(sequence),
      start: undefined as unknown as ChildCallStart,
    };
    const step = this.reachStep(child.workflowId, 'child', { workType: workflowType });
    // Where the command goes among this activation's commands, so one issued
    // after a rename keeps the place the call has in the code.
    const at = this.state.commands.length;
    const command: StartChildWorkflowCommand = {
      type: WorkflowCommandType.START_CHILD_WORKFLOW,
      sequence,
      workflowId: child.workflowId,
      workflowType,
      taskQueue: options?.taskQueue || this.execution.taskQueue,
      input,
      timeout: childTimeoutMillis(options),
      parentClosePolicy: options?.parentClosePolicy || ParentClosePolicy.REQUEST_CANCEL,
      retryPolicy: options?.retryPolicy,
    };
    // Issued unless the child has already completed, in which case its
    // outcome is cached under `child:{id}`.
    const issue = () => {
      const issued = this.state.commands.indexOf(command);
      const due = !this.state.pendingTaskResults.has(`child:${child.workflowId}`);
      if (due && issued < 0) {
        this.progress += 1;
        this.state.commands.splice(Math.min(at, this.state.commands.length), 0, command);
      } else if (!due && issued >= 0) {
        this.state.commands.splice(issued, 1);
      }
    };
    issue();
    child.start = {
      rename: (workflowId) => {
        child.workflowId = workflowId;
        command.workflowId = workflowId;
        step.id = workflowId;
        issue();
      },
      change: (apply) => apply(command),
    };
    return child;
  }

  /**
   * Resolve a child workflow's result from the shared replay cache, or suspend
   * until it completes.
   *
   * Shared by `executeChildWorkflow()` (start and await) and
   * `ChildWorkflowHandle.result()` (start now, await later). The worker injects
   * the child's outcome under `child:{id}`: either a success value, or a
   * `{ __orcher_child_failed__: true, message }` sentinel for a failed child.
   *
   * @throws {ChildWorkflowFailedError} If the child workflow failed
   * @internal
   */
  resolveChildWorkflowResult<T = any>(workflowType: string, workflowId: string): T | Promise<T> {
    const cacheKey = `child:${workflowId}`;
    this.cancellationFor(cacheKey);
    if (this.state.pendingTaskResults.has(cacheKey)) {
      const turn = this.turn(this.resolvedOrder.get(cacheKey));
      if (turn) {
        return turn.then(() => this.resolveChildWorkflowResult<T>(workflowType, workflowId) as T);
      }
      this.observe(cacheKey);
      const cached = this.state.pendingTaskResults.get(cacheKey);
      if (cached && typeof cached === 'object' && (cached as any).__orcher_child_failed__) {
        throw new ChildWorkflowFailedError(
          workflowType,
          workflowId,
          (cached as any).message ?? 'Child workflow failed'
        );
      }
      return cached as T;
    }
    // Not completed yet: suspend so the runtime waits for the child.
    return this.waitFor(
      `Waiting for child workflow: ${workflowType}`,
      [workflowId],
      cacheKey,
      () => this.resolveChildWorkflowResult<T>(workflowType, workflowId) as T
    );
  }

  /**
   * Start a child workflow without waiting for its result.
   *
   * Returns a handle; call `handle.result()` to wait for the child. Starting a
   * child does not suspend the parent, which makes it possible to:
   * - Start several child workflows and await them together
   * - Do other work before waiting for the result
   *
   * @param workflowName - Registered name of the child workflow
   * @param input - Input data to pass to the child workflow
   * @param options - Optional child workflow configuration
   * @returns Promise that resolves with a `ChildWorkflowHandle`
   *
   * @example
   * Parallel execution:
   * ```typescript
   * const payment = await ctx.startChildWorkflow('process-payment', paymentData);
   * const inventory = await ctx.startChildWorkflow('reserve-inventory', inventoryData);
   *
   * await ctx.sleep(Duration.fromSeconds(10));
   *
   * const [paymentResult, inventoryResult] = await Promise.all([
   *   payment.result(),
   *   inventory.result(),
   * ]);
   * ```
   *
   * @example
   * With options:
   * ```typescript
   * const child = await ctx.startChildWorkflow('process-order', orderData, {
   *   workflowId: `order-${orderId}`,
   *   taskQueue: 'orders',
   *   timeout: Duration.fromMinutes(5),
   *   parentClosePolicy: ParentClosePolicy.ABANDON,
   * });
   * ```
   */
  startChildWorkflow<T = any>(
    workflowName: string,
    input: any,
    /** @deprecated Chain the options on the call: `.workflowId(..)`, `.taskQueue(..)`, ... */
    options?: ChildWorkflowOptions
  ): ChildWorkflowCall<ChildWorkflowHandle<T>> {
    let child: ChildStarted;
    try {
      child = this.beginChild(workflowName, input, options);
    } catch (error) {
      return new ChildWorkflowCall<ChildWorkflowHandle<T>>(
        undefined,
        () => undefined as unknown as ChildWorkflowHandle<T>,
        error
      );
    }
    // Starting does not suspend: the handle's result() suspends later, so
    // several children can be started before any is awaited. The handle
    // shares this context, so its result() resolves from the same
    // `child:{id}` cache entry as executeChildWorkflow. runId is derived from
    // the id (informational only) so it does not consume values from
    // ctx.random.
    return new ChildWorkflowCall<ChildWorkflowHandle<T>>(child.start, () => {
      const { workflowId, workflowType } = child;
      const handle = new ChildWorkflowHandle<T>(
        workflowId,
        `run_${workflowId}`,
        workflowType,
        this
      );
      this.state.childWorkflows.set(workflowId, handle);
      return handle;
    });
  }

  /**
   * Send an event to a child this workflow started, once across replays.
   *
   * The engine keeps no record a worker could read for a send, so it runs as
   * an inline step: the first run issues the command and journals the step,
   * and a replay returns the journaled step without issuing it again.
   *
   * @deprecated Use `handle.sendEvent(..)` on the handle `startChildWorkflow`
   * gives, as every SDK does.
   */
  async sendEventToChild(workflowId: string, eventName: string, payload: unknown): Promise<void> {
    return this.sendChildEvent(workflowId, eventName, payload);
  }

  /** @internal Used by `ChildWorkflowHandle.sendEvent()` */
  async sendChildEvent(workflowId: string, eventName: string, payload: unknown): Promise<void> {
    EventHelpers.validateEventName(eventName);
    await this.execute(`send_event:${workflowId}:${eventName}`, async () => {
      const command: SendEventCommand = {
        type: WorkflowCommandType.SEND_EVENT,
        sequence: this.state.sequence,
        targetWorkflowId: workflowId,
        eventName,
        payload,
      };
      this.addCommand(command);
      return null;
    });
  }

  /**
   * Cancel a child this workflow started, once across replays; see
   * `sendEventToChild`.
   *
   * @deprecated Use `handle.cancel()` on the handle `startChildWorkflow`
   * gives, as every SDK does.
   */
  async cancelChildWorkflow(workflowId: string): Promise<void> {
    return this.cancelChild(workflowId);
  }

  /** @internal Used by `ChildWorkflowHandle.cancel()` */
  async cancelChild(workflowId: string): Promise<void> {
    await this.execute(`cancel_child:${workflowId}`, async () => {
      const command: CancelChildWorkflowCommand = {
        type: WorkflowCommandType.CANCEL_CHILD_WORKFLOW,
        sequence: this.state.sequence,
        workflowId,
      };
      this.addCommand(command);
      return null;
    });
  }

  /**
   * Get workflow name from string
   * @internal
   */
  private getWorkflowName(workflowRef: string): string {
    return workflowRef;
  }

  // ============================================================================
  // Restart Fresh
  // ============================================================================

  /**
   * Restart the workflow with a fresh execution history.
   *
   * Starts a new execution with the same workflow ID but an empty history,
   * which keeps long-running workflows from growing their history without bound.
   * It can be called once per execution.
   *
   * **Use cases:**
   * - Long-running workflows (cron jobs, subscriptions, entity workflows)
   * - History management (prevent unbounded event history)
   * - Code updates (periodically restart so the latest code is picked up)
   * - Entity pattern (workflows representing durable objects)
   *
   * **Behavior:**
   * - Same workflow ID, different run ID
   * - Fresh event history (no previous events)
   * - New deterministic state (random, time reset)
   * - State must be passed explicitly as input
   *
   * @param input - Input data for the new execution
   * @param options - Optional configuration for the new execution
   *
   * @throws {Error} If `restartFresh()` has already been called in this execution
   *
   * @example
   * Basic restart:
   * ```typescript
   * import { workflow, Duration, WorkflowContext } from '@orcher/sdk';
   *
   * export const subscriptionWorkflow = workflow({
   *   name: 'subscription-workflow',
   *   run: async (ctx: WorkflowContext, state: SubscriptionState) => {
   *     await ctx.executeTask(chargeCustomer, state);
   *     await ctx.executeTask(sendInvoice, state);
   *
   *     await ctx.sleep(Duration.fromDays(30));
   *
   *     // Carry the state into the next cycle explicitly
   *     ctx.restartFresh({ ...state, cycle: state.cycle + 1 });
   *   },
   * });
   * ```
   *
   * @example
   * Restart as a different workflow type:
   * ```typescript
   * ctx.restartFresh(order, {
   *   workflowType: 'order-workflow-v2',
   *   taskQueue: 'orders-v2',
   * });
   * ```
   */
  restartFresh(input: any, options?: RestartFreshOptions): void {
    // restartFresh is a terminal command.
    if (this.state.restartFreshCalled) {
      throw new Error('restartFresh() has already been called. This is a terminal command.');
    }

    const command: RestartFreshCommand = {
      type: WorkflowCommandType.RESTART_FRESH,
      sequence: this.nextSequence(),
      workflowType: options?.workflowType,
      input,
      taskQueue: options?.taskQueue,
      timeout: options?.timeout === undefined ? undefined : durationToMillis(options.timeout),
      retryPolicy: options?.retryPolicy,
    };

    this.addCommand(command);
    this.state.restartFreshCalled = true;

    console.log(
      `Workflow ${this.execution.workflowId} restarting with fresh execution` +
        (options?.workflowType ? ` (new type: ${options.workflowType})` : '')
    );
  }

  /**
   * Check if restart fresh has been called
   *
   * @returns True if restartFresh() has been called
   *
   * @internal
   */
  isRestartFreshCalled(): boolean {
    return this.state.restartFreshCalled;
  }

  // ============================================================================
  // State Management
  // ============================================================================

  /**
   * Set a workflow state value.
   *
   * State is held in memory for the current activation and is not journaled.
   * It is rebuilt on replay because the workflow code that set it runs again,
   * so it must be derived only from deterministic inputs and step results.
   * Update handlers and queries can read it.
   *
   * @param key - State key
   * @param value - State value (must be JSON-serializable)
   *
   * @example
   * ```typescript
   * ctx.setState('orderStatus', { status: 'processing', step: 2 });
   * ctx.setState('attemptCount', 3);
   * ```
   */
  setState<T>(key: string, value: T): void {
    if (!key || key.trim().length === 0) {
      throw new Error('setState() requires a non-empty key');
    }

    this.state.workflowState.set(key, value);
  }

  /**
   * Get a workflow state value previously stored with `setState()`.
   *
   * @param key - State key
   * @returns State value or undefined if not found
   *
   * @example
   * ```typescript
   * const status = ctx.getState<OrderStatus>('orderStatus');
   * const count = ctx.getState<number>('attemptCount') ?? 0;
   * ```
   */
  getState<T>(key: string): T | undefined {
    if (!key || key.trim().length === 0) {
      throw new Error('getState() requires a non-empty key');
    }

    return this.state.workflowState.get(key) as T | undefined;
  }

  /**
   * Cache the workflow input so it can be reused when restarting fresh.
   *
   * @param input - Workflow input to cache
   *
   * @example
   * ```typescript
   * ctx.cacheInput(orderInput);
   * ```
   */
  cacheInput(input: any): void {
    this.state.cachedInput = input;
  }

  /**
   * Get the workflow input cached with `cacheInput()`.
   *
   * @returns Cached input or undefined
   *
   * @example
   * ```typescript
   * const originalInput = ctx.getCachedInput();
   * ```
   */
  getCachedInput<T>(): T | undefined {
    return this.state.cachedInput as T | undefined;
  }

  // ============================================================================
  // Metadata
  // ============================================================================

  /**
   * Get the workflow ID
   *
   * @returns Unique workflow ID
   *
   * @example
   * ```typescript
   * console.log(`Processing workflow ${ctx.workflowId()}`);
   * ```
   */
  workflowId(): string {
    return this.execution.workflowId;
  }

  /**
   * Get the run ID
   *
   * @returns Unique run ID for this execution attempt
   *
   * @example
   * ```typescript
   * console.log(`Run ID: ${ctx.runId()}`);
   * ```
   */
  runId(): string {
    return this.execution.runId;
  }

  /**
   * Whether the code is re-running what an earlier activation of the run
   * already ran.
   *
   * A run's code runs again from the start each time it is activated,
   * receiving the outcomes it waited for from its history. Until it has
   * received the newest outcome this activation holds, everything it does was
   * done before; from then on it is new. So it is false throughout a run's
   * first activation, and in a later one it turns false at the point the code
   * reaches work the history has no outcome for.
   *
   * Use it to avoid repeating logs or metrics on replay. Do not use it to
   * decide whether to perform an effect: run effects as tasks, which the
   * engine records, so they happen once whatever the code's replays.
   *
   * It is exact when the engine marks which of an activation's outcomes the
   * run has already observed. Without those marks the newest outcome is taken
   * as the new one, which is off in two cases: an activation with several new
   * outcomes (two tasks that finished together) reads true until the code has
   * received the newest, and one with no new outcome at all (for a query)
   * reads false past the newest outcome.
   *
   * @example
   * ```typescript
   * if (!ctx.isReplaying()) {
   *   console.log('Reached for the first time');
   * }
   * ```
   */
  isReplaying(): boolean {
    if (this.anyOutcomeSeenBefore) {
      // The activation says which outcomes the run saw before: the code
      // replays until it receives the first that is new, and throughout if
      // there is none.
      return this.firstNewOutcome === undefined || this.receivedThrough < this.firstNewOutcome;
    }
    if (this.newestOutcome > 0) {
      // Unmarked: take the newest outcome as what is new.
      return this.receivedThrough < this.newestOutcome;
    }
    // No outcome noted: a context built by hand rather than from an
    // activation, which says itself whether it replays.
    return this.state.replaying;
  }

  /**
   * Note that this activation holds an outcome for the code to receive, at
   * `order` in the run's order of outcomes, and whether the run already
   * observed it in an earlier activation as the activation marks it.
   *
   * @internal
   */
  noteOutcome(order: number, seenBefore: boolean): void {
    this.newestOutcome = Math.max(this.newestOutcome, order);
    this.heldOrders.add(order);
    if (seenBefore) {
      this.anyOutcomeSeenBefore = true;
    } else if (this.firstNewOutcome === undefined || order < this.firstNewOutcome) {
      this.firstNewOutcome = order;
    }
  }

  /** The code received the outcome at `order` in the run's order of outcomes. */
  private receivedAtOrder(order: number | undefined): void {
    if (order !== undefined && order > this.receivedThrough) {
      this.receivedThrough = order;
    }
  }

  /** The code received the outcome held under `key`, without its clock
   * moving. */
  private received(key: string): void {
    this.receivedAtOrder(this.resolvedOrder.get(key));
  }

  /** The latest place in the run's order of outcomes of any outcome this
   * activation holds for the code to receive; 0 if it holds none. */
  private newestOutcome = 0;

  /** The earliest place of an outcome the activation marks as new to the run. */
  private firstNewOutcome: number | undefined;

  /** Whether the activation marks any outcome as observed before. */
  private anyOutcomeSeenBefore = false;

  /** The latest place of an outcome the code has received so far. */
  private receivedThrough = 0;

  /**
   * How far the code has been handed the outcomes the run holds, as a place
   * in the order the run observes them; unset while nothing steps the code,
   * when every outcome is there at once.
   *
   * Stepped, the code is handed one outcome at a time, in that order, and
   * runs as far as it can before it is handed the next, on the first run and
   * on every replay alike. Steps are numbered in the order the code reaches
   * them, so this keeps their numbers: without it, branches whose results are
   * already in the journal would go on in the order they were called in, not
   * the order their results came back in, and reach their next steps in
   * another order than on the first run.
   */
  private releasedThrough: number | undefined;

  /** The places of the outcomes the run holds, handed to the code or not. */
  private readonly heldOrders = new Set<number>();

  /** Calls waiting for their turn to be handed their outcome. */
  private turnWaiters: Array<{ order: number; go: () => void }> = [];

  /** Whether the code has been handed the outcome at `order`; one with no
   * place is always there. */
  private handed(order: number | undefined): boolean {
    return (
      this.releasedThrough === undefined || order === undefined || order <= this.releasedThrough
    );
  }

  /**
   * Resolves once the code is handed the outcome at `order`, for a call
   * whose outcome the journal holds to go on in its turn, not before the
   * calls whose outcomes came first; undefined when it has been handed it.
   */
  private turn(order: number | undefined): Promise<void> | undefined {
    if (this.handed(order)) {
      return undefined;
    }
    this.progress += 1;
    this.suspendedSignal();
    return new Promise<void>((go) => this.turnWaiters.push({ order: order!, go }));
  }

  /**
   * From now on, hand the code the outcomes the run holds one at a time; see
   * `releasedThrough`.
   *
   * @internal Used by the executor before the code runs.
   */
  stepOutcomes(): void {
    this.releasedThrough ??= 0;
  }

  /**
   * Hand the code the next outcome the run holds that it has not been handed
   * yet, once it can go no further: the call waiting for it goes on. False
   * once it has been handed them all.
   *
   * @internal Used by the executor.
   */
  handNext(): boolean {
    if (this.releasedThrough === undefined) {
      return false;
    }
    let next: number | undefined;
    for (const order of this.heldOrders) {
      if (order > this.releasedThrough && (next === undefined || order < next)) {
        next = order;
      }
    }
    if (next === undefined) {
      return false;
    }
    this.releasedThrough = next;
    const update = this.recordedUpdates.get(next);
    if (update !== undefined) {
      this.recordedUpdates.delete(next);
      this.replayUpdate(update);
    }
    const due = this.turnWaiters.filter((waiter) => waiter.order <= next!);
    this.turnWaiters = this.turnWaiters.filter((waiter) => waiter.order > next!);
    for (const waiter of due) {
      waiter.go();
    }
    return true;
  }

  /**
   * The updates the engine already answered, by their place in the run's
   * order. An update's handler changes the workflow's state, which a replay
   * builds again from the start, so each runs again where it came: once the
   * code has been handed every outcome before it, before the next.
   */
  private readonly recordedUpdates = new Map<
    number,
    { name: string; args: Uint8Array | undefined }
  >();

  /** Runs an update's handler again; set by the worker. */
  private updateReplayer?: (name: string, args: Uint8Array | undefined) => Promise<unknown>;

  /** The handlers of the updates run again, not yet settled. */
  private readonly replayingUpdates = new Set<Promise<unknown>>();

  /**
   * Note an update the engine already answered, at `order` in the run's order
   * of outcomes, to run again where it came; see `recordedUpdates`.
   *
   * @internal Used when an activation is loaded.
   */
  noteRecordedUpdate(order: number, name: string, args: Uint8Array | undefined): void {
    this.recordedUpdates.set(order, { name, args });
    this.heldOrders.add(order);
  }

  /**
   * Have `replayer` run again the updates the engine already answered.
   *
   * @internal Set by the worker before the code runs.
   */
  setUpdateReplayer(
    replayer: (name: string, args: Uint8Array | undefined) => Promise<unknown>
  ): void {
    this.updateReplayer = replayer;
  }

  /**
   * Waits until the handlers of the updates run again have settled.
   *
   * @internal Used by the executor before it hands the code the next outcome.
   */
  async updatesReplayed(): Promise<void> {
    while (this.replayingUpdates.size > 0) {
      await Promise.allSettled([...this.replayingUpdates]);
    }
  }

  private replayUpdate(update: { name: string; args: Uint8Array | undefined }): void {
    const replayer = this.updateReplayer;
    if (replayer === undefined) {
      return;
    }
    // Its answer was given and recorded when it first ran: what it returns,
    // or throws, now is not asked for.
    const running = Promise.resolve()
      .then(() => replayer(update.name, update.args))
      .catch(() => undefined);
    this.replayingUpdates.add(running);
    void running.finally(() => this.replayingUpdates.delete(running));
  }

  /** Where the first of a buffered event of this name and the firing of the
   * timer `timerId` comes in the run's order, when the journal holds either. */
  private firstOf(eventName: string, timerId?: string): number | undefined {
    const orders: number[] = [];
    if (this.eventManager.getBuffer().has(eventName)) {
      const order = this.bufferedEventOrders.get(eventName)?.[0];
      if (order !== undefined) {
        orders.push(order);
      }
    }
    if (timerId !== undefined && this.state.pendingTaskResults.has(`timer:${timerId}`)) {
      const order = this.resolvedOrder.get(`timer:${timerId}`);
      if (order !== undefined) {
        orders.push(order);
      }
    }
    return orders.length > 0 ? Math.min(...orders) : undefined;
  }

  /**
   * Get the current attempt number
   *
   * @returns Attempt number (starts at 1)
   *
   * @example
   * ```typescript
   * if (ctx.attempt() > 3) {
   *   await ctx.executeTask(escalateIssue, order);
   * }
   * ```
   */
  attempt(): number {
    return this.execution.attempt;
  }

  /**
   * Get the workflow type name
   *
   * @returns Workflow type name, as given to `workflow()` or `@Workflow()`
   *
   * @example
   * ```typescript
   * console.log(`Workflow type: ${ctx.workflowType()}`);
   * ```
   */
  workflowType(): string {
    return this.execution.workflowType;
  }

  /**
   * Get the namespace
   *
   * @returns Namespace this workflow is running in
   *
   * @example
   * ```typescript
   * console.log(`Namespace: ${ctx.namespace()}`);
   * ```
   */
  namespace(): string {
    return this.execution.namespace;
  }

  /**
   * Get the task queue
   *
   * @returns Task queue this workflow is assigned to
   *
   * @example
   * ```typescript
   * console.log(`Task queue: ${ctx.taskQueue()}`);
   * ```
   */
  taskQueue(): string {
    return this.execution.taskQueue;
  }

  /**
   * Whether this run takes the new path of a change guarded by `patchId`.
   *
   * Wrap a change in `if (ctx.patched('id')) { new } else { old }` and runs
   * already in flight keep replaying the path they took, while new work takes
   * the new one:
   *
   * - A run whose history already passed this point on code without the
   *   patch (history records steps the code has not reached yet) gets
   *   `false` and replays the old path.
   * - A run that reaches this point with no recorded step ahead of it (a new
   *   run, or one that has replayed all its history) gets `true`. The engine
   *   records a marker for the patch with the run's next steps and labels the
   *   run `orcher.patch.<id>`, so it answers `true` here from then on.
   * - Asked again in the same activation, an id gets its first answer.
   *
   * The answer depends only on the run's history and where the code asks. It
   * takes no number from the step counter, so adding a `patched` call never
   * shifts the ids of later steps. Once no run without the label is left,
   * drop the old branch.
   *
   * @example
   * ```typescript
   * if (ctx.patched('fraud-check')) {
   *   await ctx.executeTask(checkFraud, order);
   * }
   * await ctx.executeTask(charge, order);
   * ```
   *
   * @throws Error when `patchId` is empty
   */
  patched(patchId: string): boolean {
    if (!patchId) {
      throw new Error('patched() requires a patch id');
    }
    const first = this.patchAnswers.get(patchId);
    if (first !== undefined) {
      return first;
    }
    let taken = this.recordedPatches.has(patchId);
    if (!taken) {
      const issued = new Set([...this.valuesRun, ...this.issuedBefore]);
      for (const step of this.reachedSteps) {
        if (step.kind !== 'patch') {
          issued.add(step.id);
        }
      }
      taken = this.recordedSteps.every((step) => issued.has(step));
    }
    this.patchAnswers.set(patchId, taken);
    // Sent in its place among the steps: sdk-core holds the answer to the
    // steps issued before it.
    this.progress += 1;
    this.reachedSteps.push({ id: patchId, kind: 'patch', taken, sequence: this.state.sequence });
    return taken;
  }

  /**
   * The patch markers the run's history holds and every step it records, by
   * the key its outcome is named by. The worker calls it before the workflow
   * runs.
   *
   * @internal
   */
  setHistoryMarks(patches: readonly string[], steps: readonly string[]): void {
    this.recordedPatches = new Set(patches);
    this.recordedSteps = [...steps];
  }

  /**
   * Marks the activation a verify activation (a release check's): the code
   * is replayed against the history and runs nothing it does not record. The
   * worker calls it before the workflow runs.
   *
   * @internal
   */
  setVerifying(verifying: boolean): void {
    this.verifying = verifying;
  }

  private verifying = false;
  private recordedPatches = new Set<string>();
  private recordedSteps: string[] = [];
  /**
   * The steps a held run's code reached in its earlier activations, which a
   * `patched` call counts as issued, as the kernel does: it puts those calls
   * ahead of each continuation's answer.
   */
  private readonly issuedBefore = new Set<string>();
  /** The closures the code ran in this activation (not read back). */
  private readonly valuesRun = new Set<string>();
  /** Each patch id asked in this activation, with its first answer. */
  private readonly patchAnswers = new Map<string, boolean>();

  // ============================================================================
  // Event Methods
  // ============================================================================

  /**
   * Wait for an external event.
   *
   * Suspends the workflow until the named event is received. If the event is
   * already buffered, returns it immediately.
   *
   * @param eventName - Name of the event to wait for
   * @returns Promise that resolves with the event payload
   *
   * @example
   * ```typescript
   * // Wait for approval event
   * const approval = await ctx.waitForEvent<ApprovalData>('approve');
   * if (approval.approved) {
   *   // Continue processing
   * }
   * ```
   */
  async waitForEvent<T = any>(eventName: string): Promise<T> {
    EventHelpers.validateEventName(eventName);
    // Under the kernel's step-id scheme a wait is a durable call like any
    // other, and takes its number on every path, found or parked.
    const kernelSequence = this.kernelLineage === undefined ? undefined : this.nextSequence();

    // The oldest event of this name is received if it came before any
    // cancellation request; otherwise the request is delivered here.
    this.cancellationAt(
      this.eventManager.getBuffer().has(eventName),
      this.bufferedEventOrders.get(eventName)?.[0]
    );

    // If event is already buffered (replay path), return it in its turn.
    if (this.eventManager.getBuffer().has(eventName)) {
      const turn = this.turn(this.firstOf(eventName));
      if (turn) {
        await turn;
      }
    }
    // Another wait may have taken it meanwhile.
    if (this.eventManager.getBuffer().has(eventName)) {
      return this.takeBufferedEvent(eventName) as T;
    }

    // Not buffered: push a WaitForEvent command and suspend.
    // The server releases the workflow claim (no proto command produced) so it
    // can be re-polled when SendEvent delivers an EventReceived journal entry.
    //
    // A wait is not an engine step (events are matched to waits by name), so
    // it takes no number from the step counter on any path. If parking took
    // one and finding the event did not, a step issued beside the wait would
    // get another id once the event had arrived. The sequence only labels the
    // command. Under the kernel's step-id scheme it took its own number above.
    const sequence = kernelSequence ?? this.state.sequence;
    this.addCommand({
      type: WorkflowCommandType.WAIT_FOR_EVENT,
      sequence,
      stepId: this.stepIdFor('await', sequence, `event_${eventName}_${sequence}`),
      eventName,
    } as any);

    const reason = `Waiting for event: ${eventName}`;
    if (this.parked === undefined) {
      return this.suspend(reason, [`event:${eventName}`]);
    }
    // Held: a later continuation brings the event.
    for (;;) {
      while (!this.eventManager.getBuffer().has(eventName)) {
        await this.park(reason, [`event:${eventName}`]);
      }
      await this.turn(this.firstOf(eventName));
      // Another wait may have taken it meanwhile.
      if (this.eventManager.getBuffer().has(eventName)) {
        break;
      }
    }
    return this.takeBufferedEvent(eventName) as T;
  }

  /**
   * Wait for an external event, with a timeout.
   *
   * Suspends the workflow until the named event is received or the timeout
   * elapses, and says which came first: `{ arrived: true, value }` with the
   * event's payload, or `{ arrived: false }` at the deadline. An event sent
   * without a payload arrives with `value` `null`, so it differs from a
   * timeout, as Go's `arrived` flag and Rust's `Option` tell them apart.
   *
   * @param eventName - Name of the event to wait for
   * @param timeout - How long to wait, a `Duration`
   * @returns Promise of the event or the deadline. The deadline is a durable
   *   timer, so it holds across worker restarts and fires even while no
   *   worker is running the workflow.
   *
   * @example
   * ```typescript
   * // Wait for approval with 24-hour timeout
   * const approval = await ctx.waitForEventWithTimeout<ApprovalData>(
   *   'approve',
   *   Duration.fromHours(24)
   * );
   *
   * if (!approval.arrived) {
   *   // Timed out
   *   await ctx.executeTask(escalateOrder, order);
   * } else if (approval.value.approved) {
   *   // Approved
   *   await ctx.executeTask(processOrder, order);
   * }
   * ```
   */
  async waitForEventWithTimeout<T = any>(
    eventName: string,
    timeout: Duration
  ): Promise<EventWait<T>> {
    EventHelpers.validateEventName(eventName);

    const timeoutMs = durationToMillis(timeout, 'timeout');
    if (timeoutMs <= 0) {
      throw new Error('Timeout must be greater than 0');
    }

    // The timeout is a durable timer raced against the event. The timer is a
    // real engine command with a working fire path; the wait itself produces
    // no engine command, so the timer is what makes "parked until either the
    // event or the deadline" true on the engine side.
    //
    // The timer id is derived from the event name and how many waits on that
    // name this activation has issued, and it is allocated before anything
    // else, on every path. Allocating it only when the wait parks would give
    // the next wait on the same name a different id on replay than it had
    // live, and that wait would then find an earlier wait's fired timer and
    // time out for no reason. It is deliberately not the step sequence: a
    // wait takes no number from the step counter on any path (see
    // `waitForEvent`).
    //
    // Under the kernel's step-id scheme the wait and its deadline timer are two
    // durable calls, each taking its number on every path, and the timer is
    // named by its number like any other.
    const kernelSequences =
      this.kernelLineage === undefined
        ? undefined
        : { wait: this.nextSequence(), timer: this.nextSequence() };
    const timerId = kernelSequences
      ? this.stepIdFor('timer', kernelSequences.timer, '')
      : this.eventTimeoutTimerId(eventName);
    // Reached on every path, whichever of the event and the deadline wins:
    // the journal holds this timer whenever an earlier activation parked here.
    this.reachStep(timerId, 'timer', { durationMs: timeoutMs });
    // Which of the event and the deadline the journal shows first, once
    // either has come.
    // This wait's result is the event or the deadline, whichever the journal
    // recorded first; if neither came before a cancellation request, the request
    // is delivered here.
    const cancellation = (): void => {
      const timerFired = this.state.pendingTaskResults.has(`timer:${timerId}`);
      {
        const received: Array<number | undefined> = [];
        if (this.eventManager.getBuffer().has(eventName)) {
          received.push(this.bufferedEventOrders.get(eventName)?.[0]);
        }
        if (timerFired) {
          received.push(this.resolvedOrder.get(`timer:${timerId}`));
        }
        const known = received.filter((order): order is number => order !== undefined);
        this.cancellationAt(
          received.length > 0,
          known.length > 0 && known.length === received.length ? Math.min(...known) : undefined
        );
      }
    };
    const decide = (): EventWait<T> | undefined => {
      cancellation();
      // The event or the deadline is this wait's once the code is handed the
      // first of them.
      if (!this.handed(this.firstOf(eventName, timerId))) {
        return undefined;
      }
      const fired = this.state.pendingTaskResults.get(`timer:${timerId}`);
      const timerFired = this.state.pendingTaskResults.has(`timer:${timerId}`);
      // A fired-timer marker without a position is treated as later than any
      // event, so a buffered event still wins.
      const firedAt =
        fired && typeof fired === 'object' && typeof fired.firedAt === 'number'
          ? (fired.firedAt as number)
          : Number.POSITIVE_INFINITY;

      // Whichever the journal shows first decides. An event that arrived after
      // the deadline fired stays buffered for the next wait: this wait already
      // timed out in an earlier activation, and a replay must not change that.
      if (this.eventManager.getBuffer().has(eventName)) {
        const eventAt = this.bufferedEventPositions.get(eventName)?.[0] ?? Number.NEGATIVE_INFINITY;
        if (!timerFired || eventAt < firedAt) {
          return { arrived: true, value: this.takeBufferedEvent(eventName) as T };
        }
      }
      if (timerFired) {
        this.observe(`timer:${timerId}`);
        return { arrived: false };
      }
      return undefined;
    };
    cancellation();
    for (;;) {
      const turn = this.turn(this.firstOf(eventName, timerId));
      if (!turn) {
        break;
      }
      await turn;
    }
    const now = decide();
    if (now) {
      return now;
    }

    // Neither arrived yet: park on the event and start the deadline timer.
    // The timer is not canceled when the event wins; the engine's cancel only
    // journals the cancellation and the timer fires anyway, which costs one
    // harmless extra replay and nothing else.
    // Under this SDK's own scheme the sequence fields only label the commands;
    // the counter is not advanced (see `waitForEvent`).
    const sequence = kernelSequences?.wait ?? this.state.sequence;
    this.addCommand({
      type: WorkflowCommandType.WAIT_FOR_EVENT,
      sequence,
      stepId: this.stepIdFor('await', sequence, `event_${eventName}_${sequence}`),
      eventName,
      timeoutMs,
    } as any);
    const timerCommand: StartTimerCommand = {
      type: WorkflowCommandType.START_TIMER,
      sequence: kernelSequences?.timer ?? sequence,
      timerId,
      durationMs: timeoutMs,
    };
    this.addCommand(timerCommand);

    const reason = `Waiting for event (with timeout): ${eventName}`;
    if (this.parked === undefined) {
      return this.suspend(reason, [`event:${eventName}`, timerId]);
    }
    // Held: a later continuation brings the event or the deadline.
    for (;;) {
      await this.park(reason, [`event:${eventName}`, timerId]);
      await this.turn(this.firstOf(eventName, timerId));
      const later = decide();
      if (later) {
        return later;
      }
    }
  }

  /**
   * Buffer an incoming event.
   *
   * The workflow executor calls this when an event is received from an external
   * source. Workflow code should not call it.
   *
   * @param eventName - Name of the event
   * @param payload - Event payload
   * @param position - The event's journal position among this activation's
   *   jobs. Omitted means "before everything", so the event wins any race
   *   with a deadline timer.
   * @param atMs - When the engine journaled it, if known.
   * @param order - Where it comes in the order the run observes its
   *   outcomes, if known, to tell whether it came before a cancellation
   *   request.
   *
   * @internal
   */
  bufferEvent(
    eventName: string,
    payload: any,
    position?: number,
    atMs?: number,
    order?: number
  ): void {
    this.eventManager.bufferEvent(eventName, payload);
    const positions = this.bufferedEventPositions.get(eventName) ?? [];
    positions.push(position ?? Number.NEGATIVE_INFINITY);
    this.bufferedEventPositions.set(eventName, positions);
    const times = this.bufferedEventTimes.get(eventName) ?? [];
    times.push(atMs);
    this.bufferedEventTimes.set(eventName, times);
    const orders = this.bufferedEventOrders.get(eventName) ?? [];
    orders.push(order);
    this.bufferedEventOrders.set(eventName, orders);
    if (order !== undefined) {
      this.heldOrders.add(order);
    }
  }

  /** Journal positions of buffered events, kept in step with the buffer. */
  private readonly bufferedEventPositions = new Map<string, number[]>();

  /** When each buffered event was journaled, kept in step with the buffer. */
  private readonly bufferedEventTimes = new Map<string, Array<number | undefined>>();

  /** Where each buffered event comes in the run's order of outcomes, kept in
   * step with the buffer. */
  private readonly bufferedEventOrders = new Map<string, Array<number | undefined>>();

  /** Take the next buffered event for a name, keeping positions in step. The
   * workflow's clock moves to when the event was journaled. */
  private takeBufferedEvent(eventName: string): any {
    this.bufferedEventPositions.get(eventName)?.shift();
    this.receivedAtOrder(this.bufferedEventOrders.get(eventName)?.shift());
    const atMs = this.bufferedEventTimes.get(eventName)?.shift();
    if (atMs !== undefined) {
      this._time.advanceTo(atMs);
    }
    return this.eventManager.getBuffer().pop(eventName);
  }

  // ============================================================================
  // Query Methods
  // ============================================================================

  /**
   * Register a query handler.
   *
   * Query handlers let external systems inspect workflow state without
   * modifying it. Queries are read-only.
   *
   * @param name - Query name (must be unique)
   * @param handler - Query handler function
   * @param options - Optional query configuration
   *
   * @example
   * ```typescript
   * ctx.registerQueryHandler('getOrderStatus', () => {
   *   return ctx.getState('orderStatus') || 'pending';
   * });
   * ```
   *
   * @example
   * ```typescript
   * ctx.registerQueryHandler(
   *   'getOrderTotal',
   *   () => ctx.getState('total'),
   *   { cacheTtl: Duration.fromMinutes(1) }
   * );
   * ```
   */
  registerQueryHandler<T>(name: string, handler: QueryHandler<T>, options?: QueryOptions): void {
    QueryHelpers.validateQueryName(name);
    this.queryManager.registerHandler(name, handler, options);
  }

  /**
   * Register an update handler: a client's `update` of this name runs it with
   * the update's argument, and gets what it returns. Unlike a query, an
   * update may change the workflow's state: on every replay the handler runs
   * again where the update came, so what it changed stays. Like the workflow's
   * own code, it must do the same each time it runs. A handler registered with the
   * `@Update()` decorator takes precedence over one of the same name here.
   *
   * @param name - Update name
   * @param handler - Runs the update; it may be async
   *
   * @example
   * ```typescript
   * ctx.registerUpdateHandler('addItem', (item: Item) => {
   *   items.push(item);
   *   return items.length;
   * });
   * ```
   */
  registerUpdateHandler<I = any, R = any>(
    name: string,
    handler: (input: I) => R | Promise<R>
  ): void {
    if (typeof name !== 'string' || name.trim() === '') {
      throw new TypeError('An update handler needs a name');
    }
    if (typeof handler !== 'function') {
      throw new TypeError(`The update handler for '${name}' must be a function`);
    }
    this.updateHandlers.set(name, handler);
  }

  /** Whether an update handler of this name is registered. @internal */
  hasUpdateHandler(name: string): boolean {
    return this.updateHandlers.has(name);
  }

  /** Run the update handler of this name. @internal */
  async executeUpdate(name: string, input: unknown): Promise<unknown> {
    const handler = this.updateHandlers.get(name);
    if (!handler) {
      throw new Error(`No handler registered for update '${name}'`);
    }
    return handler(input);
  }

  /**
   * Execute a registered query.
   *
   * The executor calls this when a client queries the workflow.
   * Query handlers should be synchronous and read-only.
   *
   * @param name - Query name
   * @param options - Query options
   * @returns Query result
   *
   * @internal
   */
  executeQuery<T>(name: string, options?: QueryOptions): T {
    const result = this.queryManager.executeQuery<T>(name, options);
    return result.value;
  }

  /**
   * Check whether a query handler is registered.
   *
   * @param name - Query name
   * @returns True if handler exists
   */
  hasQueryHandler(name: string): boolean {
    return this.queryManager.hasHandler(name);
  }

  /**
   * Get the names of all registered queries.
   *
   * @returns Array of query names
   */
  getQueryNames(): string[] {
    return this.queryManager.getQueryNames();
  }

  // ============================================================================
  // Internal Methods
  // ============================================================================

  /**
   * Get next sequence number
   *
   * @internal
   */
  private nextSequence(): number {
    return this.state.sequence++;
  }

  /**
   * Runs the context under the kernel's step-id scheme: steps named the
   * kernel's way, random values from the kernel's generator seeded with
   * `seed`. The worker calls it before the workflow runs.
   *
   * @internal
   */
  bindKernelScheme(lineage: string, seed: Uint8Array): void {
    this.kernelLineage = lineage;
    this._random = WorkflowRandom.fromKernelSeed(this.execution.workflowId, seed);
  }

  /**
   * The id of a step of `kind` (`task`, `timer`, `value`, `await`) made by the
   * call numbered `sequence`: the kernel's, `{kind}-{sequence}`, for a run
   * under its scheme, `own` otherwise.
   *
   * @internal
   */
  stepIdFor(kind: string, sequence: number, own: string): string {
    return this.kernelLineage === undefined ? own : `${kind}-${sequence}`;
  }

  /** The id of a child started without one, by the call numbered `sequence`. */
  private defaultChildId(sequence: number): string {
    return this.kernelLineage === undefined
      ? `child_${sequence}`
      : `${this.kernelLineage}-child-${sequence}`;
  }

  /**
   * Add a command to the command queue
   *
   * @internal
   */
  private addCommand(command: WorkflowCommand): void {
    this.progress += 1;
    this.state.commands.push(command);
  }

  /** Every step the code reached this activation, in order. */
  private readonly reachedSteps: ReachedStep[] = [];

  /**
   * Record that the code reached the step with this id: a task, a timer or a
   * child workflow, whether its outcome is already in the journal or its
   * command is issued now. sdk-core holds the activation to having reached
   * every step the journal recorded, which is how it tells that the code no
   * longer replays the run (see `takeReachedSteps`).
   *
   * @internal
   */
  reachStep(
    stepId: string,
    kind: StepKind,
    called: { workType?: string; durationMs?: number } = {}
  ): ReachedStep {
    this.progress += 1;
    const step: ReachedStep = { id: stepId, kind, ...called };
    this.reachedSteps.push(step);
    return step;
  }

  /**
   * The ids of the steps the code reached this activation, for the
   * activation's result. sdk-core compares them with the steps the journal
   * recorded: a recorded step left unreached by an activation that issues new
   * work or ends the workflow is reported as non-determinism, and the
   * activation is retried instead of applied.
   *
   * @internal Used by the executor
   */
  takeReachedSteps(): string[] {
    return this.takeReached().map((step) => step.id);
  }

  /**
   * The steps the code reached this activation, with their kinds, as
   * `takeReachedSteps` gives their ids. The kernel protocol sends each one as
   * a call of its kind.
   *
   * @internal Used by the executor
   */
  takeReached(): ReachedStep[] {
    const taken = this.reachedSteps.splice(0);
    if (this.parked !== undefined) {
      for (const step of taken) {
        if (step.kind !== 'patch') {
          this.issuedBefore.add(step.id);
        }
      }
    }
    return taken;
  }

  /**
   * The steps the code has reached so far, left in place.
   *
   * @internal
   */
  reachedSoFar(): ReachedStep[] {
    return [...this.reachedSteps];
  }

  /**
   * Wait for a step that is not done: its outcome arrives with a later
   * activation, which runs the workflow's code again from the start.
   *
   * Returns a promise that never settles, so the code that awaits it goes no
   * further in this activation, and tells the executor a step is waiting.
   * Nothing is thrown: a `catch` or `finally` around the step does not run,
   * and neither does what follows a `Promise.allSettled`. All suspension
   * points (`executeTask`, `waitForEvent`, sessions, …) route through here.
   *
   * @internal
   */
  private suspend(reason: string, pendingOperations: string[]): Promise<never> {
    this.suspensionRequested = true;
    this.suspensionOps = pendingOperations;
    this.suspensionWhy = reason;
    this.progress += 1;
    this.suspendedSignal();
    return new Promise<never>(() => {});
  }

  /**
   * Wait for the outcome held under `key`, then hand the code what `receive`
   * reads of it.
   *
   * A run replayed from the start suspends here (`suspend`) and reads the
   * outcome back on a later activation. A run the worker holds waits instead,
   * and moves on in the activation that brings the outcome.
   */
  private waitFor<R>(
    reason: string,
    pendingOperations: string[],
    key: string,
    receive: () => R
  ): Promise<R> {
    if (this.parked === undefined) {
      return this.suspend(reason, pendingOperations);
    }
    return (async () => {
      while (!this.state.pendingTaskResults.has(key)) {
        await this.park(reason, pendingOperations);
      }
      // Received in its turn: see `releasedThrough`.
      await this.turn(this.resolvedOrder.get(key));
      return receive();
    })();
  }

  /**
   * As `suspend`, for a run the worker holds: the promise resolves when the
   * next continuation is loaded, for the caller to look again for what it
   * waits on, and park again if it has not come.
   */
  private park(reason: string, pendingOperations: string[]): Promise<void> {
    this.suspensionRequested = true;
    this.suspensionOps = pendingOperations;
    this.suspensionWhy = reason;
    this.progress += 1;
    this.suspendedSignal();
    return new Promise<void>((resolve) => this.parked!.push(resolve));
  }

  /**
   * Hold this run between activations: from now on a step that has to wait
   * parks, and the code moves on when a continuation brings its outcome
   * (`continueActivation`), instead of being run again from the start.
   *
   * @internal Set by the worker before the run's first activation runs.
   */
  holdBetweenActivations(): void {
    this.parked ??= [];
  }

  /** Whether the worker holds this run between activations. @internal */
  isHeld(): boolean {
    return this.parked !== undefined;
  }

  /**
   * Start the run's next activation, a continuation whose outcomes are
   * loaded: every parked wait looks again, in the order they parked, and
   * parks again if its outcome has not come. The waits of this activation
   * are counted afresh.
   *
   * @internal Used by the worker for a run it holds.
   */
  continueActivation(): void {
    this.suspensionRequested = false;
    this.suspensionOps = [];
    this.suspensionWhy = '';
    this.suspended = new Promise<void>((resolve) => {
      this.suspendedSignal = resolve;
    });
    const parked = this.parked ?? [];
    this.parked = [];
    for (const wake of parked) {
      wake();
    }
  }

  /**
   * Resolves when a step first has to wait in this activation; never, in an
   * activation that runs to its end.
   *
   * @internal
   */
  whenSuspended(): Promise<void> {
    return this.suspended;
  }

  /** Why the most recent suspension was requested. @internal */
  suspensionReason(): string {
    return this.suspensionWhy;
  }

  /**
   * What the code has done so far this activation, as a count that only
   * grows, and whether a closure it started is still running.
   *
   * @internal
   */
  activity(): { progress: number; closuresRunning: boolean } {
    return { progress: this.progress, closuresRunning: this.runningClosures.size > 0 };
  }

  /**
   * Whether a suspension was requested during this activation. The executor uses
   * this to re-assert suspension when a workflow swallows the signal.
   *
   * @internal
   */
  wasSuspensionRequested(): boolean {
    return this.suspensionRequested;
  }

  /** Pending-operation ids from the most recent suspension request. @internal */
  pendingSuspensionOps(): string[] {
    return this.suspensionOps;
  }

  /**
   * Register automatic queries for observability
   *
   * @internal
   */
  private registerAutomaticQueries(): void {
    // Workflow identification queries
    this.registerQueryHandler('workflow_id', () => this.workflowId());
    this.registerQueryHandler('workflow_type', () => this.workflowType());
    this.registerQueryHandler('run_id', () => this.runId());
    this.registerQueryHandler('is_replaying', () => this.isReplaying());
    this.registerQueryHandler('attempt', () => this.attempt());
    this.registerQueryHandler('namespace', () => this.namespace());
    this.registerQueryHandler('task_queue', () => this.taskQueue());

    // Comprehensive workflow info
    this.registerQueryHandler('workflow_info', () => ({
      workflowId: this.workflowId(),
      runId: this.runId(),
      workflowType: this.workflowType(),
      namespace: this.namespace(),
      taskQueue: this.taskQueue(),
      attempt: this.attempt(),
      isReplaying: this.isReplaying(),
      restartFreshCalled: this.state.restartFreshCalled,
    }));

    // Restart fresh status query
    this.registerQueryHandler('restart_fresh_called', () => this.state.restartFreshCalled);
  }

  /**
   * Take all pending commands, leaving the queue empty. Used by the executor.
   *
   * @internal
   */
  takeCommands(): WorkflowCommand[] {
    const commands = this.commandsSoFar();
    this.state.commands = [];
    return commands;
  }

  /**
   * The activation's commands so far, in the order `takeCommands` takes them,
   * left in place.
   *
   * @internal
   */
  commandsSoFar(): WorkflowCommand[] {
    const commands = this.state.commands;
    // Closure results first, in the order the closures finished: the other
    // commands include any terminal command, which must come last, and a
    // closure can finish after the workflow issued one.
    const isClosureResult = (c: WorkflowCommand) =>
      c.type === WorkflowCommandType.RECORD_STEP_RESULT;
    return [...commands.filter(isClosureResult), ...commands.filter((c) => !isClosureResult(c))];
  }

  // ============================================================================
  // Replay Support Methods
  // ============================================================================

  /**
   * Inject a step result for replay.
   *
   * Populates the pendingTaskResults cache with results from the journal. When
   * a workflow resumes or replays, the engine sends cached results, which are
   * injected here before the workflow code runs.
   *
   * @param stepId - The step identifier (task_id or step_name)
   * @param result - The cached result to inject
   *
   * @internal Used by the service/executor during replay
   *
   * @example
   * ```typescript
   * // Before executing the workflow on replay:
   * for (const cachedResult of executionRequest.cachedResults) {
   *   ctx.injectStepResult(cachedResult.stepId, cachedResult.result);
   * }
   * ```
   */
  injectStepResult(stepId: string, result: any): void {
    this.state.pendingTaskResults.set(stepId, result);
  }

  /**
   * Record when the engine journaled each result this activation can hand the
   * workflow, keyed as the results are: a step's id, `timer:{id}`,
   * `child:{workflow id}`. Receiving one moves the workflow's clock there.
   *
   * @internal Used by the executor before the workflow runs
   */
  recordResolvedAt(resolvedAt: Record<string, number>): void {
    for (const [key, atMs] of Object.entries(resolvedAt)) {
      // A key already held keeps when and where it was first recorded: a
      // held run's continuation adds to what its earlier activations held.
      if (Number.isFinite(atMs) && !this.resolvedAt.has(key)) {
        this.resolvedAt.set(key, atMs);
      }
    }
  }

  /** When each result was journaled; see `recordResolvedAt`. */
  private readonly resolvedAt = new Map<string, number>();

  /**
   * Record where each result this activation can hand the workflow comes in
   * the order the run observes its outcomes (the kernel's resolution
   * sequence), keyed as `recordResolvedAt`. Which of a result and a
   * cancellation request came first is decided by it, never by times, which
   * tie within a millisecond.
   *
   * @internal Used by the activation loader before the workflow runs
   */
  recordResolvedOrder(resolvedOrder: Record<string, number>): void {
    for (const [key, order] of Object.entries(resolvedOrder)) {
      // A key already held keeps when and where it was first recorded: a
      // held run's continuation adds to what its earlier activations held.
      if (Number.isFinite(order) && !this.resolvedOrder.has(key)) {
        this.resolvedOrder.set(key, order);
        this.heldOrders.add(order);
      }
    }
  }

  /** Where each result comes in the run's order; see `recordResolvedOrder`. */
  private readonly resolvedOrder = new Map<string, number>();

  /** Whether the journal holds a request to cancel the workflow. */
  private cancelRequested = false;

  /** Where that request comes in the run's order of outcomes, when known. */
  private cancelRequestedOrder: number | undefined;

  /**
   * Whether the code has been told of the request. It is told once, at the first
   * wait whose result does not come before the request: the same wait on every
   * replay, since the code's order and the history's order are both fixed.
   */
  private cancelDelivered = false;

  /**
   * Whether the workflow has been told it is being cancelled.
   *
   * True from the wait at which the code learned of the request onwards: that
   * wait threw a `WorkflowError` with code `WORKFLOW_CANCELED` (test for it with
   * `isWorkflowCancellation`), and everything after it is the workflow's
   * cleanup, which runs normally. A long loop that does
   * not wait can check this to stop early. Read from the journal, so it answers
   * the same at the same point on every replay.
   */
  isCancelRequested(): boolean {
    return this.cancelDelivered;
  }

  /**
   * The journal holds a request to cancel the workflow, at `order` in the order
   * the run observes its outcomes when known. The first request is the one the
   * run is told of; a later one changes nothing.
   *
   * @internal Used by the activation loader before the workflow runs
   */
  noteCancelRequested(order: number | undefined): void {
    if (this.cancelRequested) {
      return;
    }
    this.cancelRequested = true;
    this.cancelRequestedOrder = order;
  }

  /**
   * Throw the cancellation here if this wait is where the code learns of the
   * request: one has come, the code has not been told, and this wait's result
   * (`present`, at `order` in the run's order of outcomes if known) does not
   * come before it. A result that comes before the request is received; one
   * with no known place is too, since it exists. The order decides, never
   * times, which tie within a millisecond.
   */
  private cancellationAt(present: boolean, order: number | undefined): void {
    if (!this.cancelRequested || this.cancelDelivered) {
      return;
    }
    if (present) {
      const requested = this.cancelRequestedOrder;
      if (order === undefined || requested === undefined || order < requested) {
        return;
      }
    }
    this.cancelDelivered = true;
    throw WorkflowError.canceled();
  }

  /** As `cancellationAt`, for the result held under `key`. */
  private cancellationFor(key: string): void {
    this.cancellationAt(this.state.pendingTaskResults.has(key), this.resolvedOrder.get(key));
  }

  /**
   * The workflow received what was journaled under `key`: its clock moves to
   * when that was journaled. A closure's result does not move it: the closure
   * ran inside the activation, which read the time before the result was
   * journaled, and a replay must read the same.
   */
  private observe(key: string): void {
    this.received(key);
    const atMs = this.resolvedAt.get(key);
    if (atMs !== undefined) {
      this._time.advanceTo(atMs);
    }
  }

  /**
   * Inject multiple step results for replay.
   *
   * @param results - Map of step ID to result
   *
   * @internal Used by the service/executor during replay
   */
  injectStepResults(results: Map<string, any> | Record<string, any>): void {
    if (results instanceof Map) {
      results.forEach((value, key) => {
        this.state.pendingTaskResults.set(key, value);
      });
    } else {
      Object.entries(results).forEach(([key, value]) => {
        this.state.pendingTaskResults.set(key, value);
      });
    }
  }

  /**
   * Set the replaying state. For tests.
   *
   * @param replaying - Whether the workflow is replaying
   *
   * @internal Used for testing replay behavior
   */
  setReplayingForTest(replaying: boolean): void {
    this.state.replaying = replaying;
  }

  /**
   * Get all commands without removing them from the internal state. For tests.
   *
   * @returns Array of commands
   *
   * @internal Used for testing
   */
  commandsForTest(): WorkflowCommand[] {
    return [...this.state.commands];
  }

  /**
   * Get a copy of all pending task results. For tests and debugging.
   *
   * @returns Map of step ID to cached result
   *
   * @internal Used for testing and debugging replay behavior
   */
  getPendingTaskResults(): Map<string, any> {
    return new Map(this.state.pendingTaskResults);
  }
}

/**
 * Throws the task failure a journaled result holds, when it is the sentinel a
 * terminal task failure is journaled as; returns otherwise.
 */
function throwIfTaskFailed(taskType: string, cached: unknown, fallbackMessage: string): void {
  if (cached && typeof cached === 'object' && (cached as any)[TASK_FAILED_SENTINEL_KEY]) {
    const c = cached as any;
    throw WorkflowError.taskFailed(taskType, c.attempts ?? 1, c.message || fallbackMessage, {
      errorType: c.error_type ?? '',
      failureCode: c.code ?? 'unspecified',
    });
  }
}

/** A child begun by a call, under the id it has now. */
interface ChildStarted {
  workflowType: string;
  workflowId: string;
  start: ChildCallStart;
}

function childTimeoutMillis(options?: ChildWorkflowOptions): number | undefined {
  if (options?.timeout !== undefined) return durationToMillis(options.timeout, 'timeout');
  return undefined;
}

/** A call's rate limit, checked: a key that is not empty and a whole,
 * non-negative cost. */
function checkRateLimit(rateLimit: RateLimit | undefined): RateLimit | undefined {
  if (rateLimit === undefined) {
    return undefined;
  }
  if (typeof rateLimit.key !== 'string' || rateLimit.key.trim() === '') {
    throw new TypeError('rateLimit.key must name the limit');
  }
  if (!Number.isSafeInteger(rateLimit.cost) || rateLimit.cost < 0) {
    throw new TypeError(
      `rateLimit.cost must be a whole number of 0 or more, got ${rateLimit.cost}`
    );
  }
  return { key: rateLimit.key, cost: rateLimit.cost };
}
