type State = {
	readonly phase: 'ready' | 'emitting' | 'done' | 'uncertain';
};
type Action = 'Begin' | 'Reenter' | 'Succeed' | 'Fail' | 'AsyncReturn' | 'AfterFailure' | 'Done';
export const title = 'Record a component event';
export const state = (v: State) => ({ ready: 'Host ready', emitting: 'Event being recorded', done: 'Event recorded', uncertain: 'Host awaiting reconciliation' })[v.phase];
export const step = (action: Action) => ({ Begin: 'record event', Reenter: 'callback requests host operation', Succeed: 'sink confirms', Fail: 'sink fails', AsyncReturn: 'sink returns an async result', AfterFailure: 'request new operation', Done: 'wait' })[action] ?? action;
