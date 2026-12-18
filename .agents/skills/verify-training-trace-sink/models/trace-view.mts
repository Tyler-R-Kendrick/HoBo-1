type State = {
	readonly drains: number;
	readonly queue: readonly { readonly name: 'original' | 'changed'; readonly attr: 'original' | 'changed' }[];
};
type Action = 'Record' | 'MutateName' | 'MutateAttr' | 'Drain' | 'Wait';
export const title = 'Record and drain training traces';
export const state = (v: State) => Object.keys(v.queue).length > 0 ? 'Spans queued' : v.drains > 0 ? 'Queue drained' : 'Queue empty';
export const step = (action: Action) => ({ Record: 'record span', MutateName: 'edit source span', MutateAttr: 'edit source attributes', Drain: 'drain queue', Wait: 'wait' })[action] ?? action;
