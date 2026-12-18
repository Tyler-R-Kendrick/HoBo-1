type State = {
  readonly phase: 'checking' | 'accepted' | 'refused' | 'crashed';
};
type Action = 'Evaluate';
export const state = (v: State) => ({
  checking: 'Budget evaluation requested',
  accepted: 'Valid context evaluated',
  refused: 'Malformed context refused',
  crashed: 'Malformed context crashed',
})[v.phase];

export const step = (action: Action) => ({ Evaluate: 'validate context and measurements' })[action] ?? action;
