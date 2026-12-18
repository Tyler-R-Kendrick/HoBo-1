type State = {
	readonly phase: 'new' | 'running' | 'validated' | 'failed' | 'done';
};
type Action = 'Start' | 'Step' | 'Validate' | 'Fail' | 'Commit' | 'Wait';
export const title = 'Commit training traces';
export const state = (v: State) => ({ new: 'Run requested', running: 'Building candidate and trace batch', validated: 'Candidate validated', failed: 'Run failed with queue unchanged', done: 'Trace batch committed' })[v.phase];
export const step = (action: Action) => ({ Start: 'start run', Step: 'score proposal', Validate: 'validate candidate', Fail: 'run fails', Commit: 'append trace batch', Wait: 'wait' })[action] ?? action;
