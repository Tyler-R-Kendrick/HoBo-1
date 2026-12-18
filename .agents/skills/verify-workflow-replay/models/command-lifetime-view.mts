type State = {
 readonly phase: string;
 readonly scope: string;
 readonly terminal: boolean;
};
type Action = 'Schedule' | 'StartWrite' | 'Acknowledge' | 'StartEffect' | 'Finish' | 'Cancel' | 'Close' | 'Done';
export const title = 'Finish a workflow command scope';
export const state = (v: State) => {
 if (v.terminal) return 'Scope completed';
 if (v.scope === 'closed') return 'Scope aborted';
 if (v.phase === 'idle') return 'Scope open';
 if (v.phase === 'done') return 'Command finished';
 return 'Command outstanding';
};
export const step = (action: Action) => ({
 Schedule:'schedule command',
 StartWrite:'start journal write',
 Acknowledge:'acknowledge journal write',
 StartEffect:'start effect',
 Finish:'finish command',
 Cancel:'cancel further work',
 Close:'finish scope',
 Done:'finish',
})[action] ?? action;
