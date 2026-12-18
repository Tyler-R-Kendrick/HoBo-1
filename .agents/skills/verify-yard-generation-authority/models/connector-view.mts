type State = {
	readonly called: string;
	readonly phase: string;
};
type Action = string;
export const title = 'Call the approved generation connector';
export const state = (v: State) => v.phase === 'checked' ? 'Approved connector checked' : v.called === 'approved' ? 'Approved connector called' : 'Different connector called';
export const step = (action: Action, from: State, to: State) => action === 'Invoke' ? (to.called === 'approved' ? 'call the pinned connector' : 'registry redirects the call') : 'finish';
