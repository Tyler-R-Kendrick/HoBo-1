type State = {
	readonly accepted: boolean;
	readonly phase: string;
};
type Action = 'Verify' | 'Done';
export const title = 'Verify a strict GitHub assignment';
export const state = (v: State) => v.phase === 'observed' ? 'GitHub evidence observed' : v.accepted ? 'Assignment verified' : 'Assignment unavailable';
export const step = (action: Action) => ({Verify:'check scope, runner, group, labels and current job',Done:'finish'})[action] ?? action;
