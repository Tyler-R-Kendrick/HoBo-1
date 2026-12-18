type State = {
	readonly phase: 'received' | 'checked' | 'refused' | 'done';
};
type Action = 'Check' | 'Use' | 'Done';
export const title = 'Read a workflow journal';
export const state = (v: State) => ({ received: 'Journal received', checked: 'Stream identity verified', refused: 'Foreign stream refused', done: 'Journal used' })[v.phase];
export const step = (action: Action) => ({ Check: 'verify stream identity', Use: 'use verified journal', Done: 'wait' })[action] ?? action;
