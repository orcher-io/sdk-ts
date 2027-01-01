/**
 * Workflow activations as the kernel protocol (`orcher.kernel.v1`) carries them.
 *
 * The kernel hands a workflow activation over as a `RunActivation`: the run's
 * history already resolved into the outcomes its code observes. `loadActivation`
 * loads those into a fresh `WorkflowContext`; the worker runs the workflow's
 * code in it, and `answerActivation` turns what the code did into a
 * `RunActivationResult`: every durable call the code made, in issue order,
 * those answered from history marked satisfied, with the queries and updates
 * answered.
 *
 * Step ids are the ones this SDK has always made (`TS_V0`): a task's
 * `${name}_${seq}`, a timer's `timer_${seq}`, a child's workflow id, and so
 * on. They travel in `Command.stepId`, or in `StartChild.workflowId` for a
 * child.
 *
 * @module @orcher/sdk/worker/activation
 * @internal
 */

import { TASK_FAILED_SENTINEL_KEY, type TaskFailureCode } from '../errors';
import { toPayload } from '../core/bridge/payload';
import { WorkflowCommandType, WorkflowContext, type ReachedStep } from '../workflow/context';
import {
  DEFAULT_MAX_ATTEMPTS,
  ParentClosePolicy,
  durationToMillis,
  type Duration as SdkDuration,
  type RetryPolicy as WorkflowRetryPolicy,
} from '../workflow/types';
import type { Duration } from '../core/generated/google/protobuf/duration';
import type { Timestamp } from '../core/generated/google/protobuf/timestamp';
// Messages are built with `create()`, so a field added to the protocol takes
// its default here instead of breaking the build.
import {
  AwaitEvent,
  CancelChild,
  CancelTimer,
  Command,
  Commands,
  CompleteRun,
  End,
  EndCancelled,
  Failure,
  FailRun,
  FailureCode,
  Outcome,
  OrphanPolicy,
  ActivationMode,
  Patch,
  Payload,
  ProtocolError,
  ProtocolErrorKind,
  QueryAnswer,
  RecordValue,
  RestartFresh,
  RetryPolicy,
  RunTask,
  SendEvent,
  StartChild,
  StartTimer,
  StepIdScheme,
  UpdateAnswer,
  type Resolution,
  type RunActivation,
  RunActivationResult,
} from '../core/generated/kernel';

/** A query the activation asks the workflow to answer. */
export interface AskedQuery {
  queryId: string;
  queryType: string;
}

/** An update the activation delivers to the workflow. */
export interface AskedUpdate {
  updateId: string;
  updateType: string;
  /** The update's argument, as its JSON encoding; absent when it has none. */
  args?: Uint8Array;
}

/** What a `RunActivation` holds for the workflow's code, loaded. */
export interface LoadedActivation {
  context: WorkflowContext;
  /** The run's id, which names the activation's result. */
  executionId: string;
  workflowType: string;
  /** The run's input, as the value the client started it with. */
  input: unknown;
  queries: AskedQuery[];
  updates: AskedUpdate[];
}

/**
 * A query or update answer as the worker's handlers produce it: a payload
 * whose bytes are number arrays.
 */
type HandlerPayload = { data: number[]; metadata: Record<string, number[]> };

export type HandlerQueryResponse = {
  query_id: string;
  result: { Success: { output: HandlerPayload } } | { Failed: { message: string } };
};

export type HandlerUpdateResponse = {
  update_id: string;
  result:
    | { Completed: { output: HandlerPayload } }
    | { Rejected: { message: string } }
    | { Failed: { message: string; errorType?: string } };
};

/** What running the workflow's code produced, as the executor reports it. */
export interface ActivationOutcome {
  success: boolean;
  /**
   * Why the run failed. `nonRetryable` when the workflow code raised it as
   * non-retryable, the way task code does; any other failure is retried as
   * the workflow's retry policy says.
   */
  error?: { message?: string; type?: string; nonRetryable?: boolean };
  commands?: any[];
  reached?: ReachedStep[];
}

/** A command the kernel protocol cannot carry: the activation is answered with a protocol error. */
export class ProtocolRefusal extends Error {}

/**
 * A continuation of a run the worker does not hold where it says: answered
 * `RUN_NOT_HELD`, and the kernel sends the run whole at once.
 */
export class RunNotHeld extends ProtocolRefusal {}

/**
 * Where a resolution comes in the order the run observes its outcomes: the
 * sequence the kernel numbered it with. Which of two outcomes came first, a
 * wait's result or a cancellation request, is decided by it, never by their
 * times, which tie within a millisecond. A resolution the kernel did not
 * number (one built by hand) keeps its place in the list, the same order.
 */
function orderOf(position: number, resolution: Resolution): number {
  const sequence = Number(resolution.sequence ?? 0);
  return Number.isSafeInteger(sequence) && sequence > 0 ? sequence : position + 1;
}

/**
 * Loads an activation's resolutions into a context for its run, as the
 * history holds them.
 *
 * `namespace` is the one the worker polled, for an activation that does not
 * name its own.
 */
export function loadActivation(activation: RunActivation, namespace: string): LoadedActivation {
  const run = activation.run;
  if (!run) {
    throw new ProtocolRefusal('the activation names no run');
  }
  const startedResolution = activation.resolutions.find((r) => r.what.oneofKind === 'started');
  const started =
    startedResolution?.what.oneofKind === 'started' ? startedResolution.what.started : undefined;
  const startedAt = started?.startedAt ?? startedResolution?.at;
  const inputPayload = started?.input[0];
  const input = inputPayload ? (decodeJson(inputPayload.data) ?? undefined) : undefined;

  // A run reading back what it already did replays: a step, child or timer
  // the history settled.
  const replaying = activation.resolutions.some(
    (r) =>
      r.what.oneofKind === 'step' || r.what.oneofKind === 'child' || r.what.oneofKind === 'timer'
  );
  const context = new WorkflowContext(
    {
      workflowId: run.workflowId || run.runId,
      runId: run.runId,
      workflowType: run.workflowType,
      // The engine counts a run's attempt from 1 (2 for the run of its first
      // workflow-level retry) and the kernel hands it over as is. Engines
      // before 0.6.0 numbered the first run 0; it reads as 1, so a first
      // run is still the first attempt there. On a current engine the floor
      // never applies.
      attempt: Math.max(started?.attempt ?? 1, 1),
      namespace: run.namespace || namespace,
      taskQueue: run.taskQueue,
    },
    replaying,
    // The workflow's clock starts when the engine recorded the start; an
    // activation that records none starts it now.
    startedAt ? millis(startedAt) : Date.now()
  );
  // A run the engine bound to the kernel's step-id scheme: its steps are
  // named the kernel's way and its random values come from the kernel's
  // generator, seeded from its history lineage.
  if (started?.stepIds === StepIdScheme.KERNEL) {
    if (!started.historyLineage) {
      throw new ProtocolRefusal(
        "the run is under the kernel's step-id scheme but has no history lineage"
      );
    }
    if (started.randomSeed.length !== 32) {
      throw new ProtocolRefusal(
        `the run is under the kernel's step-id scheme but its random seed is ` +
          `${started.randomSeed.length} bytes, not 32`
      );
    }
    context.bindKernelScheme(started.historyLineage, started.randomSeed);
  }
  // What places a `patched` call: the markers the history holds and every
  // step it records, sent whole on every activation.
  context.setHistoryMarks(activation.recordedPatches ?? [], activation.recordedSteps ?? []);
  // A release check's: the code replays its history and runs nothing more.
  context.setVerifying(activation.mode === ActivationMode.VERIFY);

  const updates = loadResolutions(context, activation.resolutions);

  return {
    context,
    executionId: run.runId,
    workflowType: run.workflowType,
    input,
    queries: activation.queries.map((query) => ({
      queryId: query.queryId,
      queryType: query.name,
    })),
    updates,
  };
}

/**
 * Loads `resolutions` into `context`: the outcomes its code receives, when
 * and in what order they were recorded, the events it can take, and a
 * request to cancel. An outcome `context` already holds keeps when and where
 * it was first recorded. Returns the updates it delivers.
 */
function loadResolutions(context: WorkflowContext, resolutions: Resolution[]): AskedUpdate[] {
  // When each outcome was recorded, and where it comes in the order the run
  // observes its outcomes, keyed as the context holds it: the first outcome
  // of a key is the one the run observes.
  const resolvedAt: Record<string, number> = {};
  const resolvedOrder: Record<string, number> = {};
  const noteResolvedAt = (key: string, at: Timestamp | undefined, order: number) => {
    if (at && !(key in resolvedAt)) {
      resolvedAt[key] = millis(at);
    }
    if (!(key in resolvedOrder)) {
      resolvedOrder[key] = order;
    }
  };

  const results: Array<[string, unknown]> = [];
  const events: Array<{
    name: string;
    payload: unknown;
    position: number;
    atMs?: number;
    order: number;
  }> = [];
  const updates: AskedUpdate[] = [];
  let cancelOrder: number | undefined;

  resolutions.forEach((resolution, index) => {
    const what = resolution.what;
    const stepId = resolution.stepId;
    const order = orderOf(index, resolution);
    // Its place among all the run's outcomes, from 0: on a continuation too,
    // whose resolutions are numbered on from the ones before.
    const position = order - 1;
    // An outcome the code waits on; an event with no name is dropped below,
    // so the code could never receive it.
    if (
      what.oneofKind === 'step' ||
      what.oneofKind === 'child' ||
      (what.oneofKind === 'timer' && stepId) ||
      (what.oneofKind === 'event' && what.event.name)
    ) {
      context.noteOutcome(order, resolution.replaying);
    }
    switch (what.oneofKind) {
      case 'step': {
        noteResolvedAt(stepId, resolution.at, order);
        const outcome = what.step.outcome;
        if (outcome?.result.oneofKind === 'value') {
          const value = decodeStepResult(outcome.result.value.data);
          if (value.ok) {
            results.push([stepId, value.value]);
          }
        } else if (outcome?.result.oneofKind === 'failure') {
          const failure = outcome.result.failure;
          results.push([
            stepId,
            {
              [TASK_FAILED_SENTINEL_KEY]: true,
              message: failure.message,
              error_type: failure.errorType,
              // Why it failed: 'application' for a task that threw,
              // 'cancelled' for one that was cancelled, and so on.
              code: failureCodeName(failure.code, outcome.end),
              attempts: outcome.attempts,
            },
          ]);
        }
        break;
      }
      case 'child': {
        const workflowId = what.child.childWorkflowId;
        const key = `child:${workflowId}`;
        noteResolvedAt(key, resolution.at, order);
        const outcome = what.child.outcome;
        const failure =
          outcome?.result.oneofKind === 'failure' ? outcome.result.failure : undefined;
        switch (outcome?.end ?? End.UNSPECIFIED) {
          case End.FAILED:
            results.push([key, childFailed(failure?.message || 'Child workflow failed')]);
            break;
          case End.CANCELLED:
            results.push([key, childFailed('child workflow was canceled')]);
            break;
          case End.TERMINATED:
            // The failure's message is the reason given for the termination,
            // empty when none was.
            results.push([
              key,
              childFailed(
                failure?.message
                  ? `child workflow was terminated: ${failure.message}`
                  : 'child workflow was terminated'
              ),
            ]);
            break;
          case End.TIMED_OUT:
            results.push([key, childFailed('child workflow timed out')]);
            break;
          default:
            if (outcome?.result.oneofKind === 'value') {
              const value = decodeStepResult(outcome.result.value.data);
              if (value.ok) {
                results.push([key, value.value]);
              }
            }
        }
        break;
      }
      case 'timer':
        if (stepId) {
          noteResolvedAt(`timer:${stepId}`, resolution.at, order);
          // Where it fired among the outcomes: a wait with a deadline takes
          // whichever of its event and its timer the run observed first.
          results.push([`timer:${stepId}`, { firedAt: position }]);
        }
        break;
      case 'event':
        if (what.event.name) {
          const data = what.event.payload?.data;
          events.push({
            name: what.event.name,
            payload: data && data.length > 0 ? (decodeJsonOr(data, null) ?? null) : null,
            position,
            atMs: resolution.at ? millis(resolution.at) : undefined,
            order,
          });
        }
        break;
      case 'update':
        if (resolution.at) {
          // Recorded in history: the engine answered it already. It runs
          // again where it came, so the state it set is there.
          context.noteRecordedUpdate(order, what.update.name, what.update.args[0]?.data);
          break;
        }
        // Not yet in history: it waits for this activation's answer.
        updates.push({
          updateId: what.update.updateId,
          updateType: what.update.name,
          args: what.update.args[0]?.data,
        });
        break;
      case 'cancel':
        // The first request is the one the run is told of.
        if (cancelOrder === undefined) {
          cancelOrder = order;
        }
        break;
      // A child history records as started keeps the id it was started under,
      // which this SDK always gives it again: nothing to load.
      case 'childStarted':
      case 'started':
      case undefined:
        break;
    }
  });

  context.recordResolvedAt(resolvedAt);
  context.recordResolvedOrder(resolvedOrder);
  if (cancelOrder !== undefined) {
    context.noteCancelRequested(cancelOrder);
  }
  for (const [key, value] of results) {
    context.injectStepResult(key, value);
  }
  for (const { name, payload, position, atMs, order } of events) {
    context.bufferEvent(name, payload, position, atMs, order);
  }

  return updates;
}

/**
 * Loads a continuation into `context`, the context of the run the worker
 * holds: the outcomes after the last one its code was given are added to
 * what it holds, and the history's marks are read again, since a `patched`
 * call places itself against every step the history records.
 *
 * @throws {ProtocolRefusal} for a continuation that carries what a held run
 *   does not take (the run's start, a cancellation request, an update): where
 *   the code learns of these is decided by running it from the start, so the
 *   kernel sends the run whole.
 */
export function continueActivation(
  activation: RunActivation,
  context: WorkflowContext
): LoadedActivation {
  const run = activation.run;
  if (!run) {
    throw new ProtocolRefusal('the activation names no run');
  }
  for (const resolution of activation.resolutions) {
    const kind = resolution.what.oneofKind;
    if (kind === 'started' || kind === 'cancel' || kind === 'update') {
      throw new RunNotHeld(`a continuation that carries ${kind} is run from the start`);
    }
  }
  context.setHistoryMarks(activation.recordedPatches ?? [], activation.recordedSteps ?? []);
  loadResolutions(context, activation.resolutions);
  return {
    context,
    executionId: run.runId,
    workflowType: run.workflowType,
    input: undefined,
    queries: activation.queries.map((query) => ({
      queryId: query.queryId,
      queryType: query.name,
    })),
    updates: [],
  };
}

/**
 * The last outcome `activation` carries, as the kernel numbers it: what a
 * continuation of the run resumes after. 0 for one that carries none.
 */
export function lastSequence(activation: RunActivation): number {
  let last = 0;
  activation.resolutions.forEach((resolution, index) => {
    last = Math.max(last, orderOf(index, resolution));
  });
  return last;
}

/**
 * A failure code's name in lower case, as a task failure error reports it. A
 * failure with no code (or one this SDK does not know) takes it from how its
 * step ended, when that was a cancellation or a timeout, and is otherwise
 * `'unspecified'`.
 */
export function failureCodeName(code: FailureCode, end: End = End.UNSPECIFIED): TaskFailureCode {
  const name =
    code === FailureCode.UNSPECIFIED ? undefined : (FailureCode[code] as string | undefined);
  if (name !== undefined) {
    return name.toLowerCase() as TaskFailureCode;
  }
  switch (end) {
    case End.CANCELLED:
      return 'cancelled';
    case End.TIMED_OUT:
      return 'timed_out';
    default:
      return 'unspecified';
  }
}

/**
 * The answer to an activation: what the workflow's code produced, as the
 * kernel protocol's commands, with the queries and updates answered. A
 * failure carries the calls the code made before it, which the kernel checks
 * against history and never sends; an outcome with no `reached` (no code ran)
 * leaves the failure unchecked.
 */
export function answerActivation(
  activationId: Uint8Array,
  outcome: ActivationOutcome,
  queries: HandlerQueryResponse[],
  updates: HandlerUpdateResponse[]
): RunActivationResult {
  const answered = {
    activationId,
    queries: queries.map(queryAnswer),
    updates: updates.map(updateAnswer),
  };
  if (!outcome.success) {
    return RunActivationResult.create({
      ...answered,
      callsBeforeFailure: callsBeforeFailure(outcome),
      outcome: {
        oneofKind: 'workflowFailed',
        workflowFailed: failure({
          message: outcome.error?.message || 'Unknown error',
          nonRetryable: outcome.error?.nonRetryable === true,
          code:
            outcome.error?.type === 'NonDeterminism'
              ? FailureCode.NON_DETERMINISM
              : FailureCode.APPLICATION,
        }),
      },
    });
  }
  try {
    return RunActivationResult.create({
      ...answered,
      outcome: {
        oneofKind: 'commands',
        commands: Commands.create({
          commands: kernelCommands(outcome.commands ?? [], outcome.reached ?? []),
        }),
      },
    });
  } catch (error) {
    if (error instanceof ProtocolRefusal) {
      return protocolError(activationId, error.message);
    }
    throw error;
  }
}

/**
 * The calls a failing workflow's code made before it failed, as `commands`
 * carries them. A call the protocol cannot carry leaves the failure
 * unchecked, rather than its calls reported wrong.
 */
function callsBeforeFailure(outcome: ActivationOutcome): Commands | undefined {
  if (outcome.reached === undefined) {
    return undefined;
  }
  try {
    return Commands.create({ commands: kernelCommands(outcome.commands ?? [], outcome.reached) });
  } catch (error) {
    if (error instanceof ProtocolRefusal) {
      return undefined;
    }
    throw error;
  }
}

/** An activation the SDK could not process, answered as such. */
export function protocolError(
  activationId: Uint8Array,
  message: string,
  kind: ProtocolErrorKind = ProtocolErrorKind.UNSPECIFIED
): RunActivationResult {
  return RunActivationResult.create({
    activationId,
    outcome: {
      oneofKind: 'protocolError',
      protocolError: ProtocolError.create({ message, kind }),
    },
  });
}

/**
 * Every durable call, in issue order: the new commands as issued, with the
 * steps answered from history (reached, but not issued) marked satisfied in
 * their place among them, and each `patched` answer in its place. What was
 * reached before a command that ends the run goes ahead of it.
 */
export function kernelCommands(issued: any[], reached: ReachedStep[]): Command[] {
  const stepKey = (kind: string, id: string) => `${kind}\u0000${id}`;
  const issuedSteps = new Set<string>();
  for (const command of issued) {
    const step = stepOf(command);
    if (step) {
      issuedSteps.add(stepKey(step.kind, step.id));
    }
  }
  const out: Command[] = [];
  let next = 0;
  const satisfiedUpTo = (until?: ReachedStep) => {
    for (let step = reached[next]; step !== undefined; step = reached[next]) {
      if (until && step.kind === until.kind && step.id === until.id) {
        // The issued call itself.
        next++;
        return;
      }
      next++;
      if (!issuedSteps.has(stepKey(step.kind, step.id))) {
        out.push(satisfied(step));
      }
    }
  };
  for (const command of issued) {
    const step = stepOf(command);
    if (step) {
      // The steps reached before this one that were not issued were answered
      // from history.
      satisfiedUpTo(step);
    } else if (ENDS_RUN.has(command.type)) {
      satisfiedUpTo();
    }
    out.push(kernelCommand(command));
  }
  satisfiedUpTo();
  return out;
}

/** The commands that end the run. */
const ENDS_RUN: ReadonlySet<WorkflowCommandType> = new Set([
  WorkflowCommandType.COMPLETE_WORKFLOW,
  WorkflowCommandType.FAIL_WORKFLOW,
  WorkflowCommandType.CANCEL_WORKFLOW,
  WorkflowCommandType.RESTART_FRESH,
]);

/** The step a command issues, if it issues one. */
function stepOf(command: any): ReachedStep | undefined {
  switch (command.type) {
    case WorkflowCommandType.SCHEDULE_TASK:
      return { kind: 'task', id: command.taskId };
    case WorkflowCommandType.START_TIMER:
      return { kind: 'timer', id: command.timerId };
    case WorkflowCommandType.START_CHILD_WORKFLOW:
      return { kind: 'child', id: command.workflowId };
    default:
      return undefined;
  }
}

/**
 * The call number a step id under the kernel's scheme was made from (`task-3`
 * is call 3), so the call reaches the kernel numbered as it was named; 0 for
 * an id of this SDK's own, which the kernel does not derive from the number.
 */
function kernelSequence(kind: string, stepId: string): number {
  const match = new RegExp(`^${kind}-(\\d+)$`).exec(stepId);
  return match ? Number(match[1]) : 0;
}

/**
 * A call answered from history: its kind and id and what it called for (the
 * task type, the timer's length, the child's workflow type), which sdk-core
 * compares with what the journal recorded. No payloads.
 */
function satisfied(step: ReachedStep): Command {
  switch (step.kind) {
    case 'patch':
      // Not a step: the answer goes as it was given, for sdk-core to hold to
      // the patch rule, and records a marker when it is the first to take
      // the new path.
      return call(step.sequence ?? 0, '', {
        oneofKind: 'patch',
        patch: Patch.create({ patchId: step.id, taken: step.taken ?? false }),
      });
    case 'value':
      // A value read back: its id, no outcome.
      return call(
        kernelSequence('value', step.id),
        step.id,
        { oneofKind: 'recordValue', recordValue: RecordValue.create() },
        true
      );
    case 'task':
      return call(
        kernelSequence('task', step.id),
        step.id,
        { oneofKind: 'runTask', runTask: RunTask.create({ taskType: step.workType ?? '' }) },
        true
      );
    case 'timer':
      return call(
        kernelSequence('timer', step.id),
        step.id,
        {
          oneofKind: 'startTimer',
          startTimer: StartTimer.create(
            step.durationMs === undefined ? {} : { duration: duration(step.durationMs) }
          ),
        },
        true
      );
    case 'child':
      return call(
        0,
        '',
        {
          oneofKind: 'startChild',
          startChild: StartChild.create({
            workflowId: step.id,
            workflowType: step.workType ?? '',
          }),
        },
        true
      );
  }
}

/** A task's headers, each value the bytes of its JSON encoding. */
function headerPayloads(headers: Record<string, string> | undefined): Record<string, Payload> {
  const encoder = new TextEncoder();
  const out: Record<string, Payload> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    out[name] = { data: encoder.encode(value), metadata: { encoding: encoder.encode('json') } };
  }
  return out;
}

/**
 * A new command, as the kernel protocol carries it. The values, and the
 * defaults for those the workflow left unset, are the ones the worker sends
 * sdk-core today.
 */
function kernelCommand(command: any): Command {
  const seq = typeof command.sequence === 'number' ? command.sequence : 0;
  switch (command.type) {
    case WorkflowCommandType.SCHEDULE_TASK: {
      const policy = command.retryPolicy;
      return call(seq, command.taskId, {
        oneofKind: 'runTask',
        runTask: RunTask.create({
          taskType: command.taskType,
          taskQueue: command.taskQueue,
          input: inputPayloads(command.input),
          attemptTimeout: duration(typeof command.timeout === 'number' ? command.timeout : 300_000),
          heartbeatTimeout:
            typeof command.heartbeatTimeoutMs === 'number'
              ? duration(command.heartbeatTimeoutMs)
              : undefined,
          queueTimeout:
            typeof command.queueTimeoutMs === 'number'
              ? duration(command.queueTimeoutMs)
              : undefined,
          retryPolicy: policy ? retryPolicy(policy) : undefined,
          priority: typeof command.priority === 'number' ? command.priority : 0,
          rateLimit: command.rateLimit
            ? { key: command.rateLimit.key, cost: String(command.rateLimit.cost) }
            : undefined,
          headers: headerPayloads(command.headers),
        }),
      });
    }
    case WorkflowCommandType.START_TIMER:
      return call(seq, command.timerId, {
        oneofKind: 'startTimer',
        startTimer: StartTimer.create({ duration: duration(command.durationMs ?? 0) }),
      });
    case WorkflowCommandType.CANCEL_TIMER:
      return call(seq, '', {
        oneofKind: 'cancelTimer',
        cancelTimer: CancelTimer.create({ stepId: command.timerId }),
      });
    case WorkflowCommandType.START_CHILD_WORKFLOW:
      return call(seq, '', {
        oneofKind: 'startChild',
        startChild: StartChild.create({
          workflowId: command.workflowId,
          workflowType: command.workflowType,
          taskQueue: command.taskQueue,
          input: inputPayloads(command.input),
          executionTimeout:
            typeof command.timeout === 'number' ? duration(command.timeout) : undefined,
          orphanPolicy: orphanPolicy(command.parentClosePolicy),
          retryPolicy: command.retryPolicy ? workflowRetryPolicy(command.retryPolicy) : undefined,
        }),
      });
    case WorkflowCommandType.CANCEL_CHILD_WORKFLOW:
      return call(0, '', {
        oneofKind: 'cancelChild',
        cancelChild: CancelChild.create({ stepId: command.workflowId }),
      });
    case WorkflowCommandType.SEND_EVENT:
      // Any run of the target receives it. Numbered as the call it is: the
      // kernel names the send's step by its number, and the engine sends each
      // step once, so two sends given one number were one send.
      return call(command.sequence, '', {
        oneofKind: 'sendEvent',
        sendEvent: SendEvent.create({
          workflowId: command.targetWorkflowId,
          runId: '',
          name: command.eventName,
          payload: Payload.create({ data: jsonBytes(command.payload) }),
        }),
      });
    case WorkflowCommandType.RECORD_STEP_RESULT:
      return call(seq, command.stepName, {
        oneofKind: 'recordValue',
        recordValue: RecordValue.create({
          outcome: Outcome.create({
            result: {
              oneofKind: 'value',
              value: Payload.create({ data: jsonBytes(command.result) }),
            },
            end: End.COMPLETED,
            attempts: 1,
          }),
        }),
      });
    case WorkflowCommandType.WAIT_FOR_EVENT:
      return call(seq, command.stepId, {
        oneofKind: 'awaitEvent',
        awaitEvent: AwaitEvent.create({
          name: command.eventName,
          timeout: typeof command.timeoutMs === 'number' ? duration(command.timeoutMs) : undefined,
        }),
      });
    case WorkflowCommandType.COMPLETE_WORKFLOW:
      return call(0, '', {
        oneofKind: 'completeRun',
        completeRun: CompleteRun.create({ result: payloadOf(command.result) }),
      });
    case WorkflowCommandType.FAIL_WORKFLOW:
      return call(0, '', {
        oneofKind: 'failRun',
        failRun: FailRun.create({
          failure: failure({
            message: command.message ?? '',
            errorType: command.errorType ?? '',
          }),
        }),
      });
    case WorkflowCommandType.CANCEL_WORKFLOW:
      return call(0, '', { oneofKind: 'endCancelled', endCancelled: EndCancelled.create() });
    case WorkflowCommandType.RESTART_FRESH:
      return call(0, '', {
        oneofKind: 'restartFresh',
        restartFresh: RestartFresh.create({
          workflowType: command.workflowType ?? '',
          taskQueue: command.taskQueue ?? '',
          input: inputPayloads(command.input),
          executionTimeout:
            typeof command.timeout === 'number' ? duration(command.timeout) : undefined,
          retryPolicy: command.retryPolicy ? workflowRetryPolicy(command.retryPolicy) : undefined,
        }),
      });
    default:
      throw new ProtocolRefusal(
        `the workflow issued a command the kernel protocol does not carry: ${command.type}`
      );
  }
}

function call(seq: number, stepId: string, what: Command['what'], isSatisfied = false): Command {
  return Command.create({ seq: String(seq), satisfied: isSatisfied, stepId, what });
}

/**
 * A task's, child's or restart's input: one payload, the one value it receives
 * as its argument, or none when there is no input.
 */
function inputPayloads(input: unknown): Payload[] {
  if (input === undefined) {
    return [];
  }
  const payload = toPayload(input);
  return [Payload.create({ data: payload.data, metadata: { ...payload.metadata } })];
}

/** A payload the executor holds as number arrays. */
function payloadOf(payload: HandlerPayload | undefined): Payload {
  return Payload.create({
    data: Uint8Array.from(payload?.data ?? []),
    metadata: Object.fromEntries(
      Object.entries(payload?.metadata ?? {}).map(([key, value]) => [key, Uint8Array.from(value)])
    ),
  });
}

/**
 * A task's retry policy as the kernel takes it. An omitted count is the
 * documented default of 3 (0 is unlimited); an omitted delay or backoff
 * coefficient is left unset, and the kernel applies its defaults.
 */
function retryPolicy(policy: any): RetryPolicy {
  return RetryPolicy.create({
    maxAttempts: policy.maxAttempts ?? policy.max_attempts ?? DEFAULT_MAX_ATTEMPTS,
    firstDelay: retryDelay('initialInterval', policy.initialInterval),
    maxDelay: retryDelay('maxInterval', policy.maxInterval),
    delayMultiplier: policy.backoffCoefficient ?? policy.backoff_coefficient ?? 0,
    // `nonRetryableErrorTypes` is the typed field; the other two spellings
    // are accepted from untyped policies.
    neverRetryTypes:
      policy.nonRetryableErrorTypes ??
      policy.nonRetryableErrors ??
      policy.non_retryable_errors ??
      [],
  });
}

/**
 * A child's or a restart-fresh's retry policy, sent as a workflow start sends
 * one: an omitted count is the default of 3 and 0 is unlimited, an omitted
 * interval is left to the engine, and an omitted backoff coefficient is 2.
 */
function workflowRetryPolicy(policy: Partial<WorkflowRetryPolicy>): RetryPolicy {
  return RetryPolicy.create({
    maxAttempts: policy.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    firstDelay: retryDelay('initialInterval', policy.initialInterval),
    maxDelay: retryDelay('maxInterval', policy.maxInterval),
    delayMultiplier: policy.backoffCoefficient ?? 2.0,
    neverRetryTypes: policy.nonRetryableErrorTypes ?? [],
  });
}

/** A retry policy's interval for the kernel, or undefined when it is left out. */
function retryDelay(name: string, value: SdkDuration | undefined): Duration | undefined {
  if (value === undefined || value === null) return undefined;
  return duration(Math.max(0, durationToMillis(value, `retryPolicy.${name}`)));
}

function orphanPolicy(policy: unknown): OrphanPolicy {
  switch (policy) {
    case ParentClosePolicy.TERMINATE:
      return OrphanPolicy.TERMINATE;
    case ParentClosePolicy.ABANDON:
      return OrphanPolicy.ABANDON;
    default:
      return OrphanPolicy.CANCEL;
  }
}

function queryAnswer(response: HandlerQueryResponse): QueryAnswer {
  const result = response.result;
  return QueryAnswer.create({
    queryId: response.query_id,
    answer:
      'Success' in result
        ? { oneofKind: 'value', value: payloadOf(result.Success.output) }
        : { oneofKind: 'failure', failure: failure({ message: result.Failed.message }) },
  });
}

function updateAnswer(response: HandlerUpdateResponse): UpdateAnswer {
  const result = response.result;
  let answer: UpdateAnswer['answer'];
  if ('Completed' in result) {
    answer = { oneofKind: 'value', value: payloadOf(result.Completed.output) };
  } else if ('Rejected' in result) {
    answer = { oneofKind: 'rejected', rejected: failure({ message: result.Rejected.message }) };
  } else {
    answer = {
      oneofKind: 'failed',
      failed: failure({ message: result.Failed.message, errorType: result.Failed.errorType ?? '' }),
    };
  }
  return UpdateAnswer.create({ updateId: response.update_id, answer });
}

function failure(fields: Partial<Failure>): Failure {
  return Failure.create({ code: FailureCode.UNSPECIFIED, ...fields });
}

function childFailed(message: string): { __orcher_child_failed__: true; message: string } {
  return { __orcher_child_failed__: true, message };
}

/** A recorded step result: empty is null; bytes that are not JSON are not a result. */
function decodeStepResult(data: Uint8Array): { ok: true; value: unknown } | { ok: false } {
  if (data.length === 0) {
    return { ok: true, value: null };
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(data)) };
  } catch {
    return { ok: false };
  }
}

function decodeJson(data: Uint8Array): unknown {
  return decodeJsonOr(data, undefined);
}

function decodeJsonOr(data: Uint8Array, fallback: unknown): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(data));
  } catch {
    return fallback;
  }
}

/** A value's JSON encoding, `null` for none. */
function jsonBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value ?? null));
}

export function duration(ms: number): Duration {
  return {
    seconds: String(Math.floor(ms / 1000)),
    nanos: Math.round((ms % 1000) * 1_000_000),
  };
}

function millis(t: Timestamp): number {
  return Number(t.seconds) * 1000 + Math.floor(t.nanos / 1_000_000);
}
