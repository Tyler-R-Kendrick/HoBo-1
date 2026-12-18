type State = {
	readonly phase: string;
};
type Action = string;
export const title = 'Approve the funded Yard quote';
export const state = (v: State) => v.phase === 'policy' ? 'Quote awaits policy proof' : v.phase === 'issued' ? 'Approved quote admitted' : 'Unbound approval refused';
export const step = (action: Action, from: State, to: State) => action === 'Authorize' ? (to.phase === 'issued' ? 'approve this quote' : 'refuse mismatched or missing proof') : 'finish';
