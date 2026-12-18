type State = {
	readonly phase: 'received' | 'rejected' | 'rated';
};
type Action = 'Validate' | 'Done';
export const title = 'Validate workload and meter binding';
export const state = (v: State) => ({received:'Workload received',rejected:'Quote rejected',rated:'Binding accepted'})[v.phase];
export const step = (action: Action) => ({Validate:'check product, meter and charge identities',Done:'finish'})[action] ?? action;
