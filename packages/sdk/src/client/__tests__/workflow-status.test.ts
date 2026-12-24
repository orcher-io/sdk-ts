/**
 * Every status the protocol reports has a name in `WorkflowStatus`, so no run
 * that ended in a known way is reported as unknown.
 */

jest.mock('../../core/native', () => ({
  getNativeModule: () => ({}),
}));

import { WorkflowStatus as ProtocolStatus } from '../../core/generated/client';
import { WorkflowStatus } from '../../core/types';
import { statusOf } from '../protocol';

describe('workflow status', () => {
  it('names every status the protocol reports', () => {
    const reported = Object.values(ProtocolStatus).filter(
      (s): s is ProtocolStatus => typeof s === 'number' && s !== ProtocolStatus.UNSPECIFIED,
    );
    for (const status of reported) {
      expect([status, statusOf(status)]).not.toEqual([status, WorkflowStatus.Unknown]);
    }
  });

  it('reports a run that restarted fresh as such', () => {
    expect(statusOf(ProtocolStatus.RESTARTED_FRESH)).toBe(WorkflowStatus.RestartedFresh);
  });

  it('reports a status newer than the SDK as unknown', () => {
    expect(statusOf(99 as ProtocolStatus)).toBe(WorkflowStatus.Unknown);
  });

  it('reports no status as none', () => {
    expect(statusOf(ProtocolStatus.UNSPECIFIED)).toBeUndefined();
  });
});
