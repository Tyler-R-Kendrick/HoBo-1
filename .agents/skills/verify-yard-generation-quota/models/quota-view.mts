type State = {
  readonly claim: Readonly<Record<1 | 2 | 3, 'none' | 'pending' | 'ready'>>;
  readonly verified: Readonly<Record<1 | 2 | 3, boolean>>;
};
type Action = 'Reserve' | 'Ready' | 'Stutter';
export const title = 'Reserve capacity before generating a Yard';
export const state = (v: State) => {
  const claim = v.claim[1];
  const label = ({none:'No quota reservation', pending:'Quota reserved for generation', ready:'Yard counted as ready'})[claim];
  return claim === 'ready' && !v.verified[1] ? `${label}: readiness not verified` : label;
};
export const step = (action: Action, from: State, to: State) => ({
  Reserve:'reserve generation and Yard capacity',
  Ready:'record verified readiness',
  Stutter:'wait',
})[action] ?? null;
