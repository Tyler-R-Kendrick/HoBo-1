type State = {
	readonly checked: boolean;
	readonly ordered: boolean;
	readonly version: string;
};
type Action = 'Check' | 'Order' | 'Done';
export const title = 'Check pricing evidence and expiry times';
export const state = (v: State) => !v.checked && !v.ordered ? 'Inputs loaded' : v.checked && v.ordered ? (v.version === 'v3' ? 'Exact checks complete' : 'Legacy checks complete') : (v.checked ? 'Evidence checked' : 'Expiry ordered');
export const step = (action: Action) => ({Check:'check evidence interval',Order:'order credit expiry',Done:'finish'})[action] ?? action;
