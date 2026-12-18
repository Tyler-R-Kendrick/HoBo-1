type State = {
 readonly executed: boolean;
 readonly phase: 'pending' | 'claimed' | 'rematching' | 'resolved' | 'rejected';
};
type Action = string;
export const title = 'Reconcile Yard generation evidence';
export const state = (v: State) => ({pending:'Generation awaiting funding',claimed:'Funding claimed',rematching:'Provider effect completed',resolved:'Generated Yard selected',rejected:v.executed?'Evidence unavailable; reconcile retained hold':'Generation refused'})[v.phase];
export const step = (a: Action, from: State, to: State) => {
 if(a === 'Claim') return to.phase === 'claimed' ? 'claim funding' : 'refuse without funding';
 if(a === 'Provision') return 'start provider operation';
 if(a === 'Rematch') return to.phase === 'resolved' ? 'match with current evidence' : 'retain exposure for reconciliation';
 return 'finish';
};
