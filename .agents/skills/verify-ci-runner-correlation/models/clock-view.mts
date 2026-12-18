type State = {
 readonly blocked: boolean;
 readonly phase: string;
};
type Action = 'Decide' | 'Done';
export const title = 'Apply queued-runner grace';
export const state = (v: State) => {
 if (v.phase === 'observed') return 'Queued job observed';
 return v.blocked ? 'Runner retained' : 'Teardown allowed';
};
export const step = (action: Action) => ({Decide:'evaluate grace period', Done:'finish'})[action] ?? action;
