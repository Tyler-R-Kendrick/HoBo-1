type State = {
  readonly attested: boolean;
  readonly mode: string;
  readonly mutated: boolean;
  readonly phase: string;
  readonly trustedEstimate: boolean;
  readonly valid: boolean;
};
type Action = 'Approve' | 'Refuse' | 'Done';
export const title = 'Authorize a pricing quote';
export const state = (v: State) => {
  if (v.phase === 'approved') return 'Pricing evidence accepted';
  if (v.phase === 'refused') return 'Pricing evidence refused';
  if (!v.valid) return 'Pricing evidence is invalid';
  if (v.mode === 'legacy') return v.trustedEstimate ? 'Caller estimate is explicitly trusted' : 'Caller estimate has no trust';
  if (v.mutated) return 'Quote changed during attestation';
  return v.attested ? 'Quote is attested by the host' : 'Quote has no host attestation';
};
export const step = (action: Action) => ({Approve:'accept evidence',Refuse:'refuse evidence',Done:'finish'})[action] ?? action;
