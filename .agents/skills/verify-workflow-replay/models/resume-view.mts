type State = {
	readonly effects: boolean;
	readonly phase: 'checking' | 'running' | 'rejected';
};
type Action = 'Resume' | 'RunEffect' | 'Done';
export const title = 'Resume a workflow using its saved input';
export const state = (v: State) => ({checking:'Checking the saved run',running:v.effects ? 'Workflow resumed' : 'Saved run accepted',rejected:'Resume refused'})[v.phase];
export const step = (action: Action) => ({Resume:'check journal and input',RunEffect:'continue the workflow',Done:'finish'})[action] ?? action;
