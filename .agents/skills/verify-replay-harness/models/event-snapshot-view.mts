type State = {
	readonly phase: 'new' | 'captured' | 'live' | 'replayed' | 'done';
};
type Action = 'Capture' | 'Live' | 'Mutate' | 'Replay' | 'Report' | 'Done';
export const title = 'Replay from captured event history';
export const state = (v: State) => ({ new: 'Event history received', captured: 'Event history captured', live: 'Live fold completed', replayed: 'Replay fold completed', done: 'Captured read set reported' })[v.phase];
export const step = (action: Action) => ({ Capture: 'capture events', Live: 'run live fold', Mutate: 'caller edits original events', Replay: 'run replay fold', Report: 'report captured read set', Done: 'wait' })[action] ?? action;
