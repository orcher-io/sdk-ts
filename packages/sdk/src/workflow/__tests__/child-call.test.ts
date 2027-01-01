/**
 * A child workflow's options are chained on the call, as a task's are, and
 * the old third-argument options still work.
 */

import { WorkflowContext, type StartChildWorkflowCommand } from '../context';
import { Duration, ParentClosePolicy } from '../types';
import { waiting } from '../../__tests__/support/waiting';

const execution = {
  workflowId: 'wf',
  runId: 'run',
  workflowType: 'T',
  attempt: 1,
  namespace: 'default',
  taskQueue: 'q',
};

function fresh(): WorkflowContext {
  return new WorkflowContext(execution as any, false, 0);
}

function children(ctx: WorkflowContext): StartChildWorkflowCommand[] {
  return ctx
    .takeCommands()
    .filter((c) => c.type === 'START_CHILD_WORKFLOW') as StartChildWorkflowCommand[];
}

describe('a child workflow call', () => {
  it('takes its options chained on the call', async () => {
    const ctx = fresh();
    await ctx
      .startChildWorkflow('ship', { id: 1 })
      .workflowId('ship-1')
      .taskQueue('shipping')
      .executionTimeout(Duration.fromMinutes(5))
      .orphanPolicy(ParentClosePolicy.ABANDON)
      .retryPolicy({ maxAttempts: 2 });

    const [child] = children(ctx);
    expect(child).toMatchObject({
      workflowId: 'ship-1',
      workflowType: 'ship',
      taskQueue: 'shipping',
      timeout: 300_000,
      parentClosePolicy: ParentClosePolicy.ABANDON,
      retryPolicy: { maxAttempts: 2 },
    });
    expect(ctx.takeReachedSteps()).toEqual(['ship-1']);
  });

  it('gets the defaults when nothing is chained', async () => {
    const ctx = fresh();
    const handle = await ctx.startChildWorkflow('ship', {});
    const [child] = children(ctx);
    expect(child?.workflowId).toBe(handle.id());
    expect(child?.taskQueue).toBe('q');
    expect(child?.timeout).toBeUndefined();
    expect(child?.parentClosePolicy).toBe(ParentClosePolicy.REQUEST_CANCEL);
  });

  it('keeps its place among the steps, whenever it is awaited', async () => {
    const ctx = fresh();
    const first = ctx.startChildWorkflow('a', {}).workflowId('a-1');
    const second = ctx.startChildWorkflow('b', {});
    await second;
    await first;
    expect(children(ctx).map((c) => c.workflowType)).toEqual(['a', 'b']);
  });

  it('is answered from the journal under the id chained on it', async () => {
    const ctx = fresh();
    ctx.injectStepResult('child:charge-7', { ok: true });
    const result = await ctx.executeChildWorkflow('charge', {}).workflowId('charge-7');
    expect(result).toEqual({ ok: true });
    expect(children(ctx)).toEqual([]);
  });

  it('waits for the child when it has no outcome yet', async () => {
    const ctx = fresh();
    const reason = await waiting(ctx, ctx.executeChildWorkflow('charge', {}).workflowId('c-1'));
    expect(reason).toContain('charge');
    expect(children(ctx).map((c) => c.workflowId)).toEqual(['c-1']);
  });

  it('refuses options once it is awaited', async () => {
    const ctx = fresh();
    const call = ctx.startChildWorkflow('ship', {});
    await call;
    expect(() => call.taskQueue('late')).toThrow('before it is awaited');
  });

  it('refuses an execution timeout that is not positive', () => {
    const ctx = fresh();
    expect(() =>
      ctx.startChildWorkflow('ship', {}).executionTimeout(Duration.fromMilliseconds(0))
    ).toThrow(RangeError);
  });

  it('still takes the options as a third argument', async () => {
    const ctx = fresh();
    await ctx.startChildWorkflow('ship', {}, { workflowId: 'ship-2', taskQueue: 'shipping' });
    const [child] = children(ctx);
    expect(child).toMatchObject({ workflowId: 'ship-2', taskQueue: 'shipping' });
  });

  it('cancels and sends events through its handle', async () => {
    const ctx = fresh();
    const handle = await ctx.startChildWorkflow('ship', {}).workflowId('ship-3');
    ctx.takeCommands();
    await handle.cancel();
    expect(ctx.takeCommands()).toContainEqual(
      expect.objectContaining({ type: 'CANCEL_CHILD_WORKFLOW', workflowId: 'ship-3' })
    );
  });
});
