type State = {
	readonly phase: 'new' | 'captured' | 'selected' | 'done';
};
type Action = 'Capture' | 'Select' | 'Mutate' | 'Report' | 'Done';
export const title = 'Bind replay results to a captured boundary';
export const state = (v: State) => ({ new: 'Target received', captured: 'Target captured', selected: 'Events selected', done: 'Captured target reported' })[v.phase];
export const step = (action: Action) => ({ Capture: 'capture own target entries', Select: 'select events', Mutate: 'caller edits original target', Report: 'report captured boundary', Done: 'wait' })[action] ?? action;
