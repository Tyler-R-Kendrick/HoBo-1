type State = {
  readonly phase: 'unrouted' | 'admitted' | 'refused';
};
type Action = 'Route' | 'Done';
export const title = 'Route using provider-account spending';
export const state = (v: State) => ({
  unrouted: 'Read provider observations',
  admitted: 'Funded runner admitted',
  refused: 'Provider budget insufficient',
})[v.phase];
export const step = (action: Action) => ({ Route: 'include observed spending', Done: 'wait' })[action] ?? action;
