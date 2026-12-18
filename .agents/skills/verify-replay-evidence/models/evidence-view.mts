type State = {
	readonly phase: 'received' | 'parsed';
};
type Action = 'Parse' | 'EditInput' | 'EditVector' | 'EditEntry' | 'EditSeed' | 'Done';
export const title = 'Keep parsed replay evidence stable';
export const state = (v: State) => ({ received: 'Report received', parsed: 'Validated evidence available' })[v.phase];
export const step = (action: Action) => ({ Parse: 'parse and protect the evidence', EditInput: 'caller edits the original', EditVector: 'caller edits reported positions', EditEntry: 'caller edits a position', EditSeed: 'caller edits the recorded seed', Done: 'wait' })[action] ?? action;
