type State = {
  readonly phase: 'received' | 'refused' | 'parsed' | 'authorized';
};
type Action = 'Parse' | 'Authorize' | 'Done';
export const title = 'Validate placement requirements before authorization';
export const state = (v: State) => ({
  received: 'Placement request received',
  refused: 'Invalid request refused',
  parsed: 'Valid request captured',
  authorized: 'Captured request sent for host authorization',
})[v.phase];
export const step = (action: Action, from: State, to: State) => ({
  Parse: to.phase === 'refused' ? 'refuse malformed requirements' : 'capture the requirements',
  Authorize: 'ask the host to authorize placement',
  Done: 'finish',
})[action] ?? null;
