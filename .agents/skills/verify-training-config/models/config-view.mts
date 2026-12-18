type State = {
	readonly phase: 'new' | 'refused' | 'running' | 'done';
};
type Action = 'Start' | 'Advance' | 'Wait';
export const title = 'Validate and run a training configuration';
export const state = (v: State) => ({ new: 'Configuration supplied', refused: 'Configuration rejected', running: 'Optimizer running', done: 'Optimizer completed' })[v.phase];
export const step = (action: Action) => ({ Start: 'validate configuration', Advance: 'run optimizer step', Wait: 'wait' })[action] ?? action;
