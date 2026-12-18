type State = {
	readonly phase: 'pending' | 'approved' | 'rejected';
};
type Action = string;
export const title = 'Authorize local hosting';
export const state = (v: State) => ({pending:'Local work awaits host approval',approved:'Bound zero-liability proof accepted',rejected:'Local placement refused'})[v.phase];
export const step = (a: Action, from: State, to: State) => a === 'Evaluate' ? (to.phase === 'approved' ? 'approve bound zero-liability work' : 'refuse incomplete or denied proof') : 'finish';
