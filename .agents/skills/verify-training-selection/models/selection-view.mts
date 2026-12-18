type State = {
	readonly phase: 'new' | 'refused' | 'running' | 'done';
};
type Action = 'Start' | 'AnyStep' | 'Finish' | 'Wait';
export const title = 'Select a training candidate';
export const state = (v: State) => ({ new: 'Request supplied', refused: 'Invalid rewards rejected', running: 'Scoring proposals', done: 'Best candidate selected' })[v.phase];
export const step = (action: Action) => ({ Start: 'validate rewards', AnyStep: 'score proposal', Finish: 'return winner', Wait: 'wait' })[action] ?? action;
