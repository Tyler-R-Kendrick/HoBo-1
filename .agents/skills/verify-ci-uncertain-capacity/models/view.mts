type State = {
	readonly claimed: boolean;
	readonly confirmed: boolean;
	readonly phase: string;
	readonly settled: boolean;
};
type Action = string;
export const title = 'Recover capacity after an uncertain runner';
export const state = (v: State) => v.phase === 'released' ? 'Capacity released' : v.phase !== 'uncertain' ? 'Capacity reserved for runner' : !v.confirmed ? 'Runner uncertain; capacity held' : v.claimed && !v.settled ? 'Teardown confirmed; settlement pending' : 'Teardown confirmed; ready to release';
export const step = (action: Action, from: State, to: State) => to.phase === 'released' ? 'release reserved capacity' : to.phase === 'uncertain' && from.phase !== 'uncertain' ? 'runner status becomes uncertain' : to.confirmed && !from.confirmed ? 'teardown confirmed' : to.settled && !from.settled ? 'execution outcome recorded' : 'runner registers or starts';
