type State = {
	readonly phase: 'received' | 'rejected' | 'rated';
};
type Action = 'Choose' | 'Done';
export const title = 'Choose a latest measurement';
export const state = (v: State) => ({received:'Measurements received',rejected:'Ambiguous latest rejected',rated:'Latest value selected'})[v.phase];
export const step = (action: Action) => ({Choose:'compare latest instants and values',Done:'finish'})[action] ?? action;
