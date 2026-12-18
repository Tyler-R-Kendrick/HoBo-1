type State = {
  readonly clock: number;
  readonly observed: number;
  readonly phase: string;
};
type Action = 'Accept' | 'Reject' | 'Done';
export const title = 'Check hosting entitlement evidence';
export const state = (v: State) => {
  if (v.phase === 'accepted') return 'Entitlement evidence accepted';
  if (v.phase === 'rejected') return 'Entitlement evidence refused';
  return v.observed > v.clock * 2 ? 'Entitlement observation is in the future' : 'Entitlement observation is current';
};
export const step = (action: Action) => ({Accept:'accept evidence',Reject:'refuse evidence',Done:'finish'})[action] ?? action;
