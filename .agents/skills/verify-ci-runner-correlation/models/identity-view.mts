type State = {
 readonly matched: boolean;
 readonly phase: string;
};
type Action = 'Correlate' | 'Done';
export const title = 'Match a GitHub job to its runner';
export const state = (v: State) => {
 if (v.phase === 'observed') return 'Runner and job observed';
 return v.matched ? 'Runner matches' : 'Runner does not match';
};
export const step = (action: Action) => ({Correlate:'compare IDs or available names', Done:'finish'})[action] ?? action;
