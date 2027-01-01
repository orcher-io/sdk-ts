import { TestWorkflowEnvironment } from '../environment';
import type { WorkflowContext } from '../../workflow/context';

describe('restartFresh in the test environment', () => {
  let env: TestWorkflowEnvironment;

  beforeEach(async () => {
    env = await TestWorkflowEnvironment.create();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('finishes the function and records the next input and options without running it', async () => {
    const options = { taskQueue: 'next' };
    const continued = jest.fn();
    await env.executeWorkflow(
      async (ctx: WorkflowContext, cycle: number) => {
        ctx.restartFresh({ cycle: cycle + 1 }, options);
        continued();
      },
      1,
      { workflowId: 'first' }
    );
    expect(continued).toHaveBeenCalledTimes(1);
    const trace = env.getExecutionTrace('first')!;
    expect(trace.status).toBe('restarted');
    expect(trace.restartFresh).toEqual({ input: { cycle: 2 }, options });
    expect(trace.toJSON().restartFresh).toEqual(trace.restartFresh);
    expect(env.getAllExecutionTraces().size).toBe(1);
  });

  it('rejects a second call even if the first input was undefined', async () => {
    await expect(
      env.executeWorkflow(async (ctx: WorkflowContext) => {
        ctx.restartFresh(undefined);
        ctx.restartFresh(2);
      }, null)
    ).rejects.toThrow('restartFresh() has already been called. This is a terminal command.');
  });
});
