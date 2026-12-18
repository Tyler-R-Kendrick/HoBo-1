type State = {
	readonly phase: 'pending' | 'started' | 'rejected';
};
type Action = string;
export const title = 'Fund Yard generation before provisioning';
export const state = (v: State) => ({pending:'Yard generation requested',started:'Funded generation may start',rejected:'Generation refused'})[v.phase];
export const step = (a: Action, from: State, to: State) => a === 'Decide' ? (to.phase === 'started' ? 'durable funding confirmed' : 'funding missing') : 'finish';
