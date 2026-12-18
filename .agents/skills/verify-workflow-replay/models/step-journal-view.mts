type State = {
  readonly phase: 'running' | 'handling-failure' | 'finishing-success' | 'finishing-failure' | 'rejected' | 'completed' | 'failed';
};
type Action = 'ReplayCompleted' | 'ReplayFailed' | 'CatchFailure' | 'PropagateFailure' | 'BodySucceeded' | 'BodyFailed' | 'FinishSucceeded' | 'FinishFailed';
export const state = (v: State) => ({
  running: 'Replaying workflow',
  'handling-failure': 'Recorded step failed',
  'finishing-success': 'Workflow returned',
  'finishing-failure': 'Workflow failed',
  rejected: 'Inconsistent journal refused',
  completed: 'Completion recorded',
  failed: 'Failure recorded',
})[v.phase];

export const step = (action: Action) => ({
  ReplayCompleted: 'consume completed step',
  ReplayFailed: 'consume failed step',
  CatchFailure: 'catch failure and compensate',
  PropagateFailure: 'propagate failure',
  BodySucceeded: 'workflow returns',
  BodyFailed: 'workflow fails',
  FinishSucceeded: 'validate before completion',
  FinishFailed: 'validate before failure',
})[action] ?? action;
