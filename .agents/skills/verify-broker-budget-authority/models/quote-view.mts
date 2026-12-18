type State = {
	readonly phase: 'received' | 'authorized' | 'denied';
};
type Action = 'Authorize' | 'Done';
export const title = 'Authorize quote or trusted estimate';
export const state = (v: State) => ({received:'Spend evidence received',authorized:'Spend authorized',denied:'Spend denied'})[v.phase];
export const step = (action: Action) => ({Authorize:'check evidence and bounds',Done:'finish'})[action] ?? action;
