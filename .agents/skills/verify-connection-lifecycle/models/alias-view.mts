type State = {
 readonly added: boolean;
 readonly aliasTarget: string;
 readonly candidateAlias: string;
 readonly candidateId: string;
 readonly phase: 'loaded' | 'ignored' | 'rejected' | 'accepted';
};
type Action = 'Attempt' | 'Done';
export const title = 'Rebuild connection names';
export const state = (v: State) => {
 if (v.aliasTarget !== 'old') return 'Existing alias rebound';
 if (v.added && (v.candidateId === 'work' || ['work','old'].includes(v.candidateAlias))) return 'Connection names overlap';
 return ({loaded:'Replaying a connection creation', ignored:'Duplicate identity ignored', rejected:'Conflicting name rejected', accepted:'New connection added'})[v.phase];
};
export const step = (action: Action, _from: State, to: State) => ({Attempt: ({loaded:'replay connection creation', ignored:'ignore duplicate identity', rejected:'reject conflicting name', accepted:'add connection'})[to.phase], Done:'finish'})[action] ?? action;
