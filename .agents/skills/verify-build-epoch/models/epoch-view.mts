type State = {
	readonly phase: 'requested' | 'rejected' | 'ready' | 'started';
};
type Action = 'Start' | 'Wait' | 'Check';
export const title = 'Validate build timestamp';
export const state = (v: State) => ({ requested: 'Build requested', rejected: 'Timestamp rejected', ready: 'Timestamp accepted', started: 'Build starts' })[v.phase];
export const step = (action: Action, _from: State, to: State) => action === 'Check' ? (to.phase === 'rejected' ? 'reject invalid timestamp' : 'accept timestamp') : ({ Start: 'start build', Wait: 'wait' })[action] ?? action;
