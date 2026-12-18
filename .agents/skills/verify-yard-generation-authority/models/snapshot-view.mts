type State = {
	readonly phase: string;
};
type Action = string;
export const title = 'Read the Yard runtime catalog';
export const state = (v: State) => v.phase === 'reading' ? 'Runtime catalog is being read' : v.phase === 'accepted' ? 'Runtime evidence available' : 'Unavailable runtime evidence refused';
export const step = (action: Action, from: State, to: State) => action === 'Read' ? (to.phase === 'accepted' ? 'use current runtime evidence' : 'refuse unavailable evidence') : 'finish';
