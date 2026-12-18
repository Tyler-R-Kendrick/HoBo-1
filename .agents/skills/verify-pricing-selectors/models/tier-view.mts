type State = {
	readonly phase: 'received' | 'validated' | 'rejected' | 'rated';
};
type Action = 'Validate' | 'Rate' | 'Done';
export const title = 'Validate and rate tier ranges';
export const state = (v: State) => ({received:'Tier schedule received',validated:'Contiguous tiers accepted',rejected:'Invalid tiers rejected',rated:'Usage rated once'})[v.phase];
export const step = (action: Action) => ({Validate:'check tier boundaries',Rate:'rate covered usage',Done:'finish'})[action] ?? action;
