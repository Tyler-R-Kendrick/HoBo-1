type State = {
  readonly oldOpen: boolean;
  readonly phase: 'starting' | 'opened' | 'cleaning' | 'blocked' | 'clean' | 'redeployed';
  readonly replacementStarted: boolean;
  readonly tampered: boolean;
};
type Action = 'OpenListener' | 'StartupFails' | 'CleanupFails' | 'Tamper' | 'RetryCleanup' | 'CleanupSucceeds' | 'Redeploy' | 'Wait';
export const title = 'Recover from a failed test graph startup';
export const state = (v: State) => {
  if (v.tampered && v.phase === 'blocked') return 'Cleanup retry changed by caller';
  if (v.replacementStarted && v.oldOpen) return 'Replacement overlaps a leaked listener';
  if (['clean', 'redeployed'].includes(v.phase) && v.oldOpen) return 'Startup failed but listener remains open';
  return ({starting: 'Starting test graph', opened: 'One listener open', cleaning: 'Closing opened listeners', blocked: 'Cleanup failed; listener still open', clean: 'Failed startup cleaned up', redeployed: 'Replacement deployment started'})[v.phase];
};
export const step = (action: Action) => ({OpenListener:'open a listener', StartupFails:'startup fails', CleanupFails:'listener cleanup fails', Tamper:'caller tries to change the cleanup retry', RetryCleanup:'retry cleanup', CleanupSucceeds:'listener cleanup succeeds', Redeploy:'start replacement', Wait:'wait'})[action] ?? action;
