type State = {
	readonly phase: 'received' | 'quoted' | 'rejected' | 'selected' | 'not-selected';
};
type Action = 'Quote' | 'Dispatch' | 'Done';
export const title = 'Quote and select by financial completeness';
export const state = (v: State) => ({received:'Financial state received',quoted:'Quote produced',rejected:'Quote rejected',selected:'Candidate selected','not-selected':'Candidate not selected'})[v.phase];
export const step = (action: Action) => ({Quote:'check completeness and quote',Dispatch:'check eligibility',Done:'finish'})[action] ?? action;
