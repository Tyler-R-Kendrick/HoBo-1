type State = {
  readonly conflictAccepted: boolean;
  readonly inspectWhilePending: boolean;
  readonly phase: 'new' | 'running' | 'unknown' | 'checking' | 'ready';
  readonly providerWork: string;
};
type Action = 'Start' | 'RetrySame' | 'RetryConflict' | 'EditInput' | 'Finish' | 'LoseReply' | 'Inspect' | 'FinishInspect' | 'Done';
export const title = 'Retry Yard generation safely in one process';
export const state = (v: State) => {
  const label = ({new:'Generation not started', running:'Provider call in progress', unknown:'Provider outcome uncertain', checking:'Checking the existing attempt', ready:'Generation result recorded'})[v.phase];
  const faults = [];
  if (v.inspectWhilePending) faults.push('premature inspection');
  if (v.conflictAccepted) faults.push('conflicting plan accepted');
  if (v.providerWork === 'changed') faults.push('provider work changed');
  return faults.length ? `${label}: ${faults.join(', ')}` : label;
};
export const step = (action: Action, from: State, to: State) => ({
  Start:'start provider work',
  RetrySame:'reuse the pending operation',
  RetryConflict:to.conflictAccepted ? 'reuse a conflicting plan' : 'refuse a conflicting plan',
  EditInput:to.providerWork === 'changed' ? 'caller changes provider work' : 'caller edits its original request',
  Finish:'record the provider result',
  LoseReply:'provider reply is lost',
  Inspect:'inspect the existing attempt',
  FinishInspect:'record the inspected result',
  Done:'finish',
})[action] ?? null;
