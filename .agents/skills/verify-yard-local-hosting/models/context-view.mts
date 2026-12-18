type State = {
 readonly phase: 'awaiting' | 'checked' | 'approved' | 'rejected';
};
type Action = string;
export const title = 'Keep local authorization current';
export const state = (v: State) => ({awaiting:'Host policy is being evaluated',checked:'Approval returned to broker',approved:'Current approval reaches receipt',rejected:'Changed context refused'})[v.phase];
export const step = (a: Action, from: State, to: State) => {
 if(a === 'Check') return to.phase === 'checked' ? 'confirm callback context' : 'refuse changed context';
 if(a === 'Finish') return to.phase === 'approved' ? 'recheck before receipt' : 'refuse a later change';
 return 'finish';
};
