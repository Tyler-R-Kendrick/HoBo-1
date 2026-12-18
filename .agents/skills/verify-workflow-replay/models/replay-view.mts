type State = {
	readonly journaled: boolean;
	readonly phase: 'idle' | 'running' | 'effect-returned' | 'recorded' | 'crashed' | 'done';
};
type Action = 'Start' | 'RunStep' | 'JournalResult' | 'Finish' | 'Crash' | 'Restart' | 'Done';
export const title = 'Resume a durable workflow after a crash';
export const state = (v: State) => ({idle:'Ready to run',running:v.journaled ? 'Restoring saved step' : 'Running a step', 'effect-returned':'Step ran; saving result',recorded:'Step saved',crashed:'Host stopped',done:'Step complete'})[v.phase];
export const step = (action: Action) => ({Start:'start workflow',RunStep:'run step or reuse saved result',JournalResult:'save step result',Finish:'continue workflow',Crash:'host stops',Restart:'resume workflow',Done:'complete'})[action] ?? action;
