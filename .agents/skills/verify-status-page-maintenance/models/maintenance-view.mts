type Status = 'scheduled' | 'in-progress' | 'completed' | 'canceled' | 'none';
type State = {
	readonly pending: Status;
	readonly scheduled: boolean;
	readonly visible: Status;
};
type Action = 'Schedule' | 'Wait' | 'Update';
export const title = 'Track maintenance updates';
export const state = (v: State) => !v.scheduled ? v.pending === 'none' ? 'No schedule or update' : `Update received before schedule: ${v.pending}` : `Maintenance ${v.visible}`;
export const step = (action: Action, _from: State, to: State) => action === 'Update' ? `receive ${to.scheduled ? to.visible : to.pending} update` : ({ Schedule: 'receive schedule', Wait: 'wait' })[action] ?? action;
