type State = {
	readonly lastTime: number;
};
type Action = 'Sample' | 'Wait';
export const title = 'Fold status measurements';
export const state = (v: State) => v.lastTime === -1 ? 'No accepted measurement' : v.lastTime === 0 ? 'Earlier measurement current' : 'Later measurement current';
export const step = (action: Action) => ({ Sample: 'receive measurement', Wait: 'wait' })[action] ?? action;
