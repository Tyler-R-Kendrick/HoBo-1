type Phase = 'new' | 'held' | 'uncertain' | 'released' | 'settled';
type State = {
  readonly claimed: Readonly<Record<1 | 2, boolean>>;
  readonly evidence: Readonly<Record<1 | 2, boolean>>;
  readonly phase: Readonly<Record<1 | 2, Phase>>;
  readonly usage: Readonly<Record<1 | 2, 0 | 1 | 2>>;
};
type Action = 'Reserve' | 'Claim' | 'Uncertain' | 'ObserveFinal' | 'ObserveUnused' | 'Release' | 'Settle' | 'Done';
export const title = 'Protect a hosting budget through execution';
export const state = (v: State) => {
  const phase = v.phase[1];
  if (phase === 'held' || phase === 'uncertain') {
    if (v.evidence[1]) return 'Final usage and stop confirmed';
    if (phase === 'uncertain') return 'Outcome uncertain; budget held';
    return v.claimed[1] ? 'Execution claimed; budget held' : 'Budget reserved';
  }
  if (phase === 'settled' && v.usage[1] > 1) return 'Usage settled with provider overrun';
  return ({new:'Waiting for budget', released:'Unused budget released', settled:'Usage settled'})[phase];
};
export const step = (action: Action) => ({Reserve:'reserve full liability',Claim:'claim execution',Uncertain:'execution outcome uncertain',ObserveFinal:'confirm final usage and stopped source',ObserveUnused:'confirm funds are unused',Release:'release confirmed unused budget [if execution was never claimed]',Settle:'settle actual usage',Done:'finish'})[action] ?? action;
