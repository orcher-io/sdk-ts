/**
 * In-memory workflow execution for tests.
 *
 * `TestExecutor` runs a workflow function against a mock context, without an Orcher server.
 *
 * @module @orcher/sdk/testing/executor
 */

import type { WorkflowContext } from '../workflow/context';
import { EventHelpers, type EventWait } from '../workflow/events';
import type { RestartFreshOptions, WorkflowFunction } from '../workflow/types';
import { Duration, durationToMillis } from '../workflow/types';
import type { WorkflowTime } from '../workflow/time';
import type { TaskReference } from '../di/types';
import { ExecutionTrace } from './trace';
import { ChildWorkflowCall } from '../workflow/child-call';
import type { TestWorkflowOptions } from './types';
import { WorkflowIdReusePolicy } from '../client/types';
import { ErrorCode, WorkflowError } from '../errors';

/**
 * Runs workflows in memory against mocked tasks and the test clock.
 *
 * Tasks resolve through the mock task registry, and `sleep` waits on the time controller. Every
 * run records an `ExecutionTrace`. Tasks are not retried: a mock that throws fails the call.
 *
 * @internal Used by `TestWorkflowEnvironment`.
 *
 * @example
 * ```typescript
 * const executor = new TestExecutor(mockTaskRegistry, timeController);
 *
 * const result = await executor.execute(
 *   orderWorkflow,
 *   { orderId: '123', amount: 99.99 },
 *   { workflowId: 'wf-123', taskQueue: 'test-queue' }
 * );
 * ```
 */
export class TestExecutor {
  private readonly mockTaskRegistry: any; // a MockTaskRegistry
  private readonly timeController: any; // a TimeController
  private readonly traces: Map<string, ExecutionTrace> = new Map();
  private workflowIdCounter: number = 0;

  /** Pending event resolvers: key = `${workflowId}:${eventName}` */
  private readonly pendingEventResolvers: Map<string, Array<(value: any) => void>> = new Map();
  /** Pre-queued events not yet consumed: key = `${workflowId}:${eventName}` */
  private readonly queuedEvents: Map<string, any[]> = new Map();
  /** Query handlers registered by running workflows: key = `${workflowId}:${queryName}` */
  private readonly queryHandlerStore: Map<string, () => any> = new Map();
  /** Child workflow registry for recursive execution */
  private readonly childWorkflowRegistry: Map<string, WorkflowFunction<any[], any>> = new Map();

  constructor(mockTaskRegistry: any, timeController: any) {
    this.mockTaskRegistry = mockTaskRegistry;
    this.timeController = timeController;
  }

  /**
   * Deliver an event to a running workflow.
   *
   * Resume the first waiter for this name, with or without a deadline.
   * If there is none, queue the data for the next wait.
   */
  deliverEvent(workflowId: string, eventName: string, data: any): void {
    const key = `${workflowId}:${eventName}`;
    const resolvers = this.pendingEventResolvers.get(key);
    if (resolvers && resolvers.length > 0) {
      const resolve = resolvers.shift()!;
      if (resolvers.length === 0) this.pendingEventResolvers.delete(key);
      resolve(data);
    } else {
      const queue = this.queuedEvents.get(key) ?? [];
      queue.push(data);
      this.queuedEvents.set(key, queue);
    }
  }

  /**
   * Run a workflow's query handler and return its result.
   *
   * @throws {Error} If the workflow has not called `registerQueryHandler` for `queryName`
   */
  executeQuery<TResult = any>(workflowId: string, queryName: string): TResult {
    const key = `${workflowId}:${queryName}`;
    const handler = this.queryHandlerStore.get(key);
    if (!handler) {
      throw new Error(
        `No query handler registered for '${queryName}' on workflow '${workflowId}'`
      );
    }
    return handler() as TResult;
  }

  /**
   * Register the function that runs when a workflow starts a child of `workflowType`.
   *
   * `executeChildWorkflow` throws for any type not registered here.
   */
  registerChildWorkflow(workflowType: string, fn: WorkflowFunction<any[], any>): void {
    this.childWorkflowRegistry.set(workflowType, fn);
  }

  /**
   * Execute a workflow with given input.
   *
   * @param workflow - Workflow function to execute
   * @param input - Workflow input
   * @param options - Execution options
   * @returns Workflow result
   *
   * @throws {Error} If the workflow throws or runs past `options.timeout` (default 30000 ms)
   */
  async execute<TInput, TResult>(
    workflow: WorkflowFunction<[TInput], TResult>,
    input: TInput,
    options: TestWorkflowOptions = {}
  ): Promise<TResult> {
    const workflowId = options.workflowId ?? this.generateWorkflowId();
    const workflowType = workflow.name || 'anonymous';
    refuseReuse(this.traces.get(workflowId), options.workflowIdReusePolicy);

    const trace = new ExecutionTrace(workflowId, workflowType);
    this.traces.set(workflowId, trace);

    const context = this.createMockContext(workflowId, trace, options);

    const timeoutMs = durationToMillis(options.timeout ?? Duration.fromSeconds(30), 'timeout');
    // The timeout runs on the real clock, not the test clock, so `advanceTime`
    // does not bring it closer. It is cleared once the workflow settles, so a
    // finished test leaves no real timer behind to hold the process open.
    let timeoutHandle: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<typeof TIMEOUT_SYMBOL>((resolve) => {
      timeoutHandle = setTimeout(() => resolve(TIMEOUT_SYMBOL), timeoutMs);
    });

    try {
      trace.markRunning();

      const resultPromise = this.executeWorkflow(workflow, context, input);
      const result = await Promise.race([resultPromise, timeoutPromise]);

      if (result === TIMEOUT_SYMBOL) {
        trace.markTimedOut();
        throw new Error(`Workflow ${workflowType} (${workflowId}) timed out after ${timeoutMs}ms`);
      }

      trace.markCompleted(result);
      return result as TResult;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      trace.markFailed(err);
      throw err;
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  /**
   * Get execution trace for a workflow.
   *
   * @param workflowId - Workflow ID
   * @returns Execution trace or undefined if not found
   */
  getTrace(workflowId: string): ExecutionTrace | undefined {
    return this.traces.get(workflowId);
  }

  /**
   * Get all execution traces.
   *
   * @returns Map of all traces
   */
  getAllTraces(): Map<string, ExecutionTrace> {
    return new Map(this.traces);
  }

  /**
   * Clear all traces.
   */
  clearTraces(): void {
    this.traces.clear();
  }

  /**
   * Generate a workflow ID of the form `test-wf-<counter>-<wall-clock ms>`.
   */
  private generateWorkflowId(): string {
    this.workflowIdCounter++;
    return `test-wf-${this.workflowIdCounter}-${Date.now()}`;
  }

  /**
   * Execute workflow function with context and input.
   */
  private async executeWorkflow<TInput, TResult>(
    workflow: WorkflowFunction<[TInput], TResult>,
    context: WorkflowContext,
    input: TInput
  ): Promise<TResult> {
    try {
      const result = await workflow(context, input);
      return result;
    } catch (error) {
      throw error;
    }
  }

  /**
   * Create mock workflow context for testing.
   */
  private createMockContext(
    workflowId: string,
    trace: ExecutionTrace,
    options: TestWorkflowOptions
  ): WorkflowContext {
    const self = this;
    const startTimeMs = this.timeController.now().getTime();

    const sleep = async (timerId: string, ms: number): Promise<void> => {
      const fireAt = new Date(self.timeController.now().getTime() + ms);
      trace.recordTimer(timerId, Duration.fromMilliseconds(ms), fireAt);
      await self.timeController.sleep(Duration.fromMilliseconds(ms));
      trace.markTimerFired(timerId);
    };

    // Both wait methods consume the same FIFO. The optional timeout on the
    // original mock uses wall time, while a workflow deadline uses test time.
    const nextEvent = <T>(
      eventName: string,
      deadline?: number | { ms: number; result: T }
    ): Promise<T> => {
      const key = `${workflowId}:${eventName}`;
      const queue = self.queuedEvents.get(key);
      if (queue?.length) {
        const value = queue.shift();
        if (queue.length === 0) self.queuedEvents.delete(key);
        return Promise.resolve(value);
      }
      return new Promise<T>((resolve, reject) => {
        const resolvers = self.pendingEventResolvers.get(key) ?? [];
        let cancel: (() => void) | undefined;
        const receive = (value: T) => {
          cancel?.();
          resolve(value);
        };
        resolvers.push(receive);
        self.pendingEventResolvers.set(key, resolvers);

        // Other waits on this name may still be live. Remove only this one.
        const remove = () => {
          const index = resolvers.indexOf(receive);
          if (index !== -1) resolvers.splice(index, 1);
          if (resolvers.length === 0) self.pendingEventResolvers.delete(key);
        };
        if (typeof deadline === 'number') {
          if (deadline > 0) {
            const timer = setTimeout(() => {
              remove();
              reject(new Error(`waitForEvent('${eventName}') timed out`));
            }, deadline);
            cancel = () => clearTimeout(timer);
          }
        } else if (deadline) {
          const timer = self.timeController.createTimer(Duration.fromMilliseconds(deadline.ms), () => {
            remove();
            resolve(deadline.result);
          });
          cancel = () => self.timeController.cancelTimer(timer);
        }
      });
    };

    const context = {
      workflowId: () => workflowId,
      taskQueue: () => options.taskQueue ?? 'test-queue',

      // Tasks resolve through the mock task registry. Workflows pass the
      // TaskReference that @Task created, exactly as they do against the real
      // context; the mock is looked up by the reference's task name, which is
      // the name the engine would schedule. A bare name is also accepted, for
      // tests that mock a task without declaring a handler class for it.
      executeTask: async <TInput, TOutput>(
        taskRef: TaskReference<TInput, TOutput> | string,
        input: TInput
      ): Promise<TOutput> => {
        const taskName = resolveTaskName(taskRef);
        trace.recordTaskStart(taskName, input);

        try {
          const output = await self.mockTaskRegistry.execute(taskName, input);
          trace.recordTaskComplete(taskName, output);
          return output;
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          trace.recordTaskFailure(taskName, err);
          throw err;
        }
      },

      setState: async <T>(key: string, value: T): Promise<void> => {
        trace.setState(key, value);
      },

      getState: async <T>(key: string): Promise<T | undefined> => {
        return trace.getState(key) as T | undefined;
      },

      hasState: async (key: string): Promise<boolean> => {
        return trace.hasState(key);
      },

      deleteState: async (key: string): Promise<void> => {
        trace.deleteState(key);
      },

      // `sleep` waits on the test clock. It takes a Duration like the real
      // context.
      sleep: async (duration: Duration): Promise<void> =>
        sleep(self.generateTimerId(), durationToMillis(duration, 'duration')),

      sleepWithId: async (timerId: string, duration: Duration): Promise<void> => {
        if (!timerId || timerId.trim().length === 0) {
          throw new Error('sleepWithId() requires a non-empty timer ID');
        }
        const ms = durationToMillis(duration, 'duration');
        if (!Number.isFinite(ms) || ms < 0) {
          throw new Error('sleepWithId() requires a non-negative duration');
        }
        return sleep(timerId, ms);
      },

      now: (): Date => {
        return self.timeController.now();
      },

      // WorkflowTime on the test clock. The real `ctx.time.now()` is the time of
      // the current activation, which moves forward each time the workflow wakes
      // from a timer; reading the test clock gives the same progression, driven
      // by `advanceTime`.
      time: createTestWorkflowTime(() => self.timeController.now().getTime(), startTimeMs),

      waitForEvent: <T = any>(eventName: string, timeout?: Duration): Promise<T> =>
        nextEvent<T>(
          eventName,
          timeout === undefined ? undefined : durationToMillis(timeout, 'timeout')
        ),

      waitForEventWithTimeout: async <T = any>(
        eventName: string,
        timeout: Duration
      ): Promise<EventWait<T>> => {
        EventHelpers.validateEventName(eventName);
        const ms = durationToMillis(timeout, 'timeout');
        if (!Number.isFinite(ms) || ms <= 0) {
          throw new Error('Timeout must be greater than 0');
        }
        const timedOut = Symbol('timed out');
        const got = await nextEvent<T | symbol>(eventName, { ms, result: timedOut });
        return got === timedOut ? { arrived: false } : { arrived: true, value: got as T };
      },

      // The workflow registers handlers; test code runs them with `executeQuery`.
      registerQueryHandler: <T>(name: string, handler: () => T): void => {
        const key = `${workflowId}:${name}`;
        self.queryHandlerStore.set(key, handler);
      },

      // Runs the handler stored by `registerQueryHandler`. Query arguments are ignored.
      query: async <TArgs, TResult>(queryName: string, _args?: TArgs): Promise<TResult> => {
        const key = `${workflowId}:${queryName}`;
        const handler = self.queryHandlerStore.get(key);
        if (!handler) {
          throw new Error(
            `No query handler registered for '${queryName}'. ` +
            `Call ctx.registerQueryHandler('${queryName}', ...) in the workflow first.`
          );
        }
        return handler() as TResult;
      },

      // Runs the function registered with `registerChildWorkflow` in a context of
      // its own, with its own trace. An unregistered type throws.
      // Options chained on the call are taken and have no effect here.
      executeChildWorkflow: <TInput, TResult>(
        workflowType: string,
        input: TInput
      ): ChildWorkflowCall<TResult> =>
        new ChildWorkflowCall<TResult>(undefined, async (): Promise<TResult> => {
          const childWorkflowId = self.generateWorkflowId();
          trace.recordChildWorkflow(childWorkflowId, workflowType, input);

          const childFn = self.childWorkflowRegistry.get(workflowType);
          if (!childFn) {
            throw new Error(
              `Child workflow '${workflowType}' is not registered in TestExecutor. ` +
              `Call executor.registerChildWorkflow('${workflowType}', fn) before running.`
            );
          }

          const childTrace = new ExecutionTrace(childWorkflowId, workflowType);
          self.traces.set(childWorkflowId, childTrace);
          const childContext = self.createMockContext(childWorkflowId, childTrace, {
            taskQueue: options.taskQueue,
          });

          childTrace.markRunning();
          try {
            const result = await childFn(childContext, input);
            childTrace.markCompleted(result);
            return result as TResult;
          } catch (error) {
            const err = error instanceof Error ? error : new Error(String(error));
            childTrace.markFailed(err);
            throw err;
          }
        }),

      restartFresh: (input: unknown, options?: RestartFreshOptions): void => {
        trace.recordRestartFresh({ input, options });
      },

      log: (level: 'debug' | 'info' | 'warn' | 'error', message: string, data?: any): void => {
        // Logs go to the console, prefixed with the workflow ID.
        const prefix = `[TEST:${workflowId}]`;
        switch (level) {
          case 'debug':
            console.debug(prefix, message, data ?? '');
            break;
          case 'info':
            console.info(prefix, message, data ?? '');
            break;
          case 'warn':
            console.warn(prefix, message, data ?? '');
            break;
          case 'error':
            console.error(prefix, message, data ?? '');
            break;
        }
      },

      // A partial WorkflowRandom: only `random`, `uuid` and `int`. The value is
      // derived from the workflow ID alone, so a test is reproducible, and every
      // call within one workflow returns the same number.
      get random() {
        const getRandomNumber = (): number => {
          const hash = workflowId.split('').reduce((acc, char) => {
            return (acc << 5) - acc + char.charCodeAt(0);
          }, 0);
          return Math.abs(Math.sin(hash)) % 1;
        };

        return {
          random: getRandomNumber,
          uuid: (): string => {
            const timestamp = self.timeController.now().getTime();
            const random = Math.floor(getRandomNumber() * 1000000);
            return `test-uuid-${timestamp}-${random}`;
          },
          int: (min: number, max: number): number => {
            return Math.floor(getRandomNumber() * (max - min + 1)) + min;
          },
        } as any;
      },
    } as any as WorkflowContext;

    return context;
  }

  /**
   * Generate a timer ID for the trace.
   */
  private generateTimerId(): string {
    return `timer-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }
}

/**
 * Sentinel that the timeout promise resolves with, so `Promise.race` can tell a timeout apart
 * from any value the workflow returns.
 */
const TIMEOUT_SYMBOL = Symbol('TIMEOUT');

/**
 * Name a task the way the engine does: by the TaskReference's task name.
 */
function resolveTaskName(taskRef: TaskReference<any, any> | string): string {
  if (typeof taskRef === 'string') {
    return taskRef;
  }
  if (taskRef && typeof taskRef === 'object' && typeof taskRef.taskName === 'string') {
    return taskRef.taskName;
  }
  throw new Error(
    'executeTask requires a TaskReference. Use @Task() decorator to create TaskReferences.'
  );
}

/**
 * The `WorkflowTime` surface, read from the test clock.
 */
function createTestWorkflowTime(
  clockMs: () => number,
  startTimeMs: number
): Pick<
  WorkflowTime,
  'now' | 'elapsed' | 'startedAt' | 'toISOString' | 'hasElapsed' | 'remaining'
> {
  const elapsedMs = (): number => clockMs() - startTimeMs;
  return {
    now: (): Date => new Date(clockMs()),
    elapsed: (): Duration => Duration.fromMilliseconds(elapsedMs()),
    startedAt: (): Date => new Date(startTimeMs),
    toISOString: (): string => new Date(clockMs()).toISOString(),
    hasElapsed: (duration: Duration): boolean =>
      elapsedMs() >= durationToMillis(duration, 'hasElapsed'),
    remaining: (timeout: Duration): Duration =>
      Duration.fromMilliseconds(
        Math.max(0, durationToMillis(timeout, 'remaining') - elapsedMs())
      ),
  };
}

/**
 * Create a new test executor.
 *
 * @param mockTaskRegistry - Mock task registry
 * @param timeController - Time controller
 * @returns New test executor instance
 *
 * @example
 * ```typescript
 * const registry = new MockTaskRegistry();
 * const timeController = new TimeController();
 * const executor = createTestExecutor(registry, timeController);
 * ```
 */
export function createTestExecutor(mockTaskRegistry: any, timeController: any): TestExecutor {
  return new TestExecutor(mockTaskRegistry, timeController);
}

/** The states in which an execution has closed without completing. */
const CLOSED_UNCOMPLETED: ReadonlySet<string> = new Set(['failed', 'cancelled', 'timed_out']);

/**
 * Throw the engine's refusal if a start under `policy` may not use the id of
 * `earlier`, the last execution that carried it here. As an engine does, a
 * start with no policy uses an id only once. An execution that restarted
 * fresh hands its id to the next run, whatever the policy.
 */
function refuseReuse(earlier: ExecutionTrace | undefined, policy?: WorkflowIdReusePolicy): void {
  if (!earlier || earlier.status === 'restarted') return;
  let problem: string;
  if (earlier.status === 'pending' || earlier.status === 'running') {
    problem =
      policy === WorkflowIdReusePolicy.TerminateIfRunning
        ? 'it is running, and the test environment cannot end a running execution'
        : 'it is running';
  } else if (
    policy === WorkflowIdReusePolicy.AllowDuplicate ||
    policy === WorkflowIdReusePolicy.TerminateIfRunning ||
    (policy === WorkflowIdReusePolicy.AllowDuplicateFailedOnly &&
      CLOSED_UNCOMPLETED.has(earlier.status))
  ) {
    return;
  } else {
    problem = "it has already run, and the start's workflowIdReusePolicy does not allow running it again";
  }
  throw new WorkflowError(
    `Workflow already exists: ${earlier.workflowId} (${problem})`,
    ErrorCode.WORKFLOW_ALREADY_EXISTS,
    { workflowId: earlier.workflowId }
  );
}
