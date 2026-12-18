type State = {
  readonly phase: 'review' | 'eligible' | 'refused';
};
type Action = 'Check' | 'Done';
export const title = 'Validate a Yard residency attestation';
export const state = (v: State) => ({
  review: 'Residency requirement under review',
  eligible: 'Yard meets residency requirement',
  refused: 'Yard refused for residency',
})[v.phase];
export const step = (action: Action, from: State, to: State) => ({
  Check: to.phase === 'eligible' ? 'accept valid residency evidence' : 'refuse invalid or insufficient evidence',
  Done: 'finish',
})[action] ?? null;
