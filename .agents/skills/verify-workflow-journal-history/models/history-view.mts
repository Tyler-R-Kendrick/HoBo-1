type State = {
	readonly phase: 'received' | 'checked' | 'refused' | 'used';
};
type Action = 'Check' | 'Use' | 'Done';
export const title = 'Validate a workflow journal';
export const state = (v: State) => ({ received: 'Journal received', checked: 'History validated', refused: 'Damaged history refused', used: 'History used' })[v.phase];
export const step = (action: Action) => ({ Check: 'check visible history', Use: 'resume or replay', Done: 'wait' })[action] ?? action;
