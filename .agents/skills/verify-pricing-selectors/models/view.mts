type State = {
	readonly phase: 'received' | 'selected' | 'rejected' | 'rated';
};
type Action = 'Select' | 'Rate' | 'Done';
export const title = 'Rate workloads by their selectors';
export const state = (v: State) => ({received:'Workloads received',selected:'Matching charges selected',rejected:'Quote rejected',rated:'Groups rated'})[v.phase];
export const step = (action: Action) => ({Select:'select per workload',Rate:'rate each group',Done:'finish'})[action] ?? action;
