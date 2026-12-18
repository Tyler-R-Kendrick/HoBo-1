type State = {
	readonly actual: 'missing' | 'loaded' | 'torn-down';
};
type Action = 'Load' | 'Read' | 'Edit' | 'Teardown' | 'Wait';
export const title = 'Read component lifecycle';
export const state = (v: State) => ({ missing: 'Component missing', loaded: 'Component loaded', 'torn-down': 'Component torn down' })[v.actual];
export const step = (action: Action) => ({ Load: 'load component', Read: 'read lifecycle', Edit: 'edit returned record', Teardown: 'tear down component', Wait: 'wait' })[action] ?? action;
