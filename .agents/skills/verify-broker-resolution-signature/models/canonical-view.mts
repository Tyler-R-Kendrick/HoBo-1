type State = {
	readonly accepted: boolean;
	readonly phase: string;
};
type Action = 'Verify' | 'Done';
export const title = 'Verify the same resolution across hosts';
export const state = (v: State) => v.phase === 'pending' ? 'The same resolution reaches both hosts' : v.accepted ? 'The trusted signature verifies' : 'The same resolution fails verification';
export const step = (action: Action) => ({Verify:'compare the canonical payload',Done:'finish'})[action] ?? action;
