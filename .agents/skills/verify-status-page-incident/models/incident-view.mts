type State = {
	readonly lifecycle: string;
	readonly opened: boolean;
	readonly present: boolean;
};
type Action = 'Wait' | 'Update' | 'Open';
export const title = 'Track incident updates and late opens';
export const state = (v: State) => !v.present ? 'No incident' : !v.opened ? v.lifecycle === 'resolved' ? 'Resolved before its open' : 'Update received before its open' : v.lifecycle === 'resolved' ? 'Incident resolved' : 'Incident open';
export const step = (action: Action, from: State, to: State) => action === 'Update' ? to.lifecycle === 'resolved' ? 'receive resolution' : 'receive update' : action === 'Open' ? to.lifecycle === 'resolved' && from.lifecycle !== 'resolved' ? 'receive resolved open' : 'receive open' : ({ Wait: 'wait' })[action] ?? action;
