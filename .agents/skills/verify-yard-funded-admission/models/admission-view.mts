type State = {
 readonly committed: boolean;
 readonly phase: string;
};
type Action = string;
export const title = 'Admit funded Yard hosting';
export const state = (v: State) => {
 if(v.phase === 'policy') return 'Quote awaits policy approval';
 if(v.phase === 'reserving') return 'Reserve the approved liability';
 if(v.phase === 'admitted') return 'Recheck before receipt';
 if(v.phase === 'resolved') return 'Funded receipt issued';
 return v.committed ? 'Changed evidence refused; hold retained' : 'Changed evidence refused before hold';
};
export const step = (a: Action, from: State, to: State) => {
 if(a === 'Policy') return to.phase === 'reserving' ? 'confirm quote and policy context' : 'refuse changed evidence';
 if(a === 'Reserve') return to.phase === 'admitted' ? 'hold and check evidence' : 'retain hold for reconciliation';
 if(a === 'Finalize') return to.phase === 'resolved' ? 'issue current receipt' : 'retain hold for reconciliation';
 return 'finish';
};
