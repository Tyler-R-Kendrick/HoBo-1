type State = {
	readonly phase: 'received' | 'rejected' | 'accepted' | 'applied';
};
type Action = 'Validate' | 'Apply' | 'Done';
export const title = 'Validate pricing source identity';
export const state = (v: State) => ({received:'Financial state received',rejected:'Quote rejected',accepted:'Sources accepted',applied:'Source value applied'})[v.phase];
export const step = (action: Action) => ({Validate:'check tenant, identity and account',Apply:'apply source once',Done:'finish'})[action] ?? action;
