type State = {
	readonly phase: 'checking' | 'accepted' | 'reconcile';
};
type Action = 'Check' | 'Done';
export const title = 'Verify an uncertain budget hold';
export const state = (v: State) => ({ checking: 'Checking uncertainty evidence', accepted: 'Uncertain hold verified', reconcile: 'Uncertain hold needs reconciliation' })[v.phase];
export const step = (action: Action) => ({ Check: 'compare returned and stored evidence', Done: 'wait' })[action] ?? action;
