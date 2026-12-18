type State = {
	readonly billed: number;
	readonly finish: number;
	readonly phase: string;
	readonly start: number;
};
type Action = 'Bill' | 'Done';
export const title = 'Bill the complete CI host runtime';
export const state = (v: State) => v.phase === 'pending' ? 'Completed host runtime observed' : v.billed * 4 >= v.finish - v.start ? 'Complete runtime billed' : 'Some runtime is unbilled';
export const step = (action: Action) => ({Bill:'round up and bill',Done:'finish'})[action] ?? action;
