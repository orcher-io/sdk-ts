import { TestWorkflowEnvironment } from '../environment';
import { WorkflowIdReusePolicy } from '../../client/types';
import { ErrorCode, WorkflowError } from '../../errors';
import type { WorkflowContext } from '../../workflow/context';

describe('a workflow id used again in the test environment', () => {
  let env: TestWorkflowEnvironment;

  beforeEach(async () => {
    env = await TestWorkflowEnvironment.create();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  const succeeds = async (_ctx: WorkflowContext, n: number) => n;
  const fails = async (_ctx: WorkflowContext, _n: number): Promise<number> => {
    throw new Error('boom');
  };

  async function refusal(promise: Promise<unknown>): Promise<WorkflowError> {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(WorkflowError);
    expect((error as WorkflowError).code).toBe(ErrorCode.WORKFLOW_ALREADY_EXISTS);
    return error as WorkflowError;
  }

  it('starts only once without a policy, as an engine does', async () => {
    await env.executeWorkflow(succeeds, 1, { workflowId: 'order-1' });
    const error = await refusal(env.executeWorkflow(succeeds, 2, { workflowId: 'order-1' }));
    expect(error.message).toContain('order-1');
    expect(env.getExecutionTrace('order-1')!.result).toBe(1);
  });

  it('refuses a failed id too without a policy', async () => {
    await expect(env.executeWorkflow(fails, 1, { workflowId: 'order-2' })).rejects.toThrow('boom');
    await refusal(env.executeWorkflow(succeeds, 2, { workflowId: 'order-2' }));
  });

  it('runs an id again when the start allows it', async () => {
    await env.executeWorkflow(succeeds, 1, { workflowId: 'order-3' });
    const again = await env.executeWorkflow(succeeds, 2, {
      workflowId: 'order-3',
      workflowIdReusePolicy: WorkflowIdReusePolicy.AllowDuplicate,
    });
    expect(again).toBe(2);
  });

  it('runs a failed id again, but not a completed one, under AllowDuplicateFailedOnly', async () => {
    const failedOnly = { workflowIdReusePolicy: WorkflowIdReusePolicy.AllowDuplicateFailedOnly };
    await expect(env.executeWorkflow(fails, 1, { workflowId: 'failed' })).rejects.toThrow('boom');
    expect(await env.executeWorkflow(succeeds, 2, { workflowId: 'failed', ...failedOnly })).toBe(2);

    await env.executeWorkflow(succeeds, 1, { workflowId: 'completed' });
    await refusal(env.executeWorkflow(succeeds, 2, { workflowId: 'completed', ...failedOnly }));
  });

  it('refuses an id whose execution is still running, under every policy', async () => {
    let finish!: () => void;
    const open = env.executeWorkflow(
      async (ctx: WorkflowContext) => {
        await new Promise<void>((resolve) => (finish = resolve));
        return ctx.workflowId();
      },
      null,
      { workflowId: 'open' }
    );
    for (const policy of [undefined, ...Object.values(WorkflowIdReusePolicy)]) {
      await refusal(
        env.executeWorkflow(succeeds, 1, { workflowId: 'open', workflowIdReusePolicy: policy })
      );
    }
    finish();
    await expect(open).resolves.toBe('open');
  });

  it('leaves starts without a workflow id alone', async () => {
    await env.executeWorkflow(succeeds, 1);
    await env.executeWorkflow(succeeds, 2);
    expect(env.getAllExecutionTraces().size).toBe(2);
  });
});
