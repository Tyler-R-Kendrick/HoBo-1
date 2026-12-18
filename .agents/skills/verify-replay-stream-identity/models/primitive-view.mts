type State = {
	readonly phase: 'received' | 'accepted' | 'refused';
};
type Action = 'Check' | 'Done';
export const title = 'Validate replay identities';
export const state = (v: State) => ({ received: 'Identity received', accepted: 'Identity accepted', refused: 'Invalid identity refused' })[v.phase];
export const step = (action: Action) => ({ Check: 'check identity', Done: 'wait' })[action] ?? action;
