type State = {
  readonly brokerDecision: boolean;
  readonly foreignSeq: boolean;
  readonly invalidNormalized: boolean;
  readonly partial: boolean;
  readonly phase: 'received' | 'refused' | 'pending' | 'folded';
  readonly rawMismatch: boolean;
};
type Action = 'Validate' | 'Append' | 'Done';
export const title = 'Validate and capture a provider signal batch';
export const state = (v: State) => ({
  received: 'Provider signals received',
  refused: v.partial ? 'Batch refused after a partial fold' : 'Invalid batch refused',
  pending: 'Validated batch captured',
  folded: v.rawMismatch || v.invalidNormalized || v.brokerDecision || v.foreignSeq ? 'Invalid signal folded' : 'Validated signals folded',
})[v.phase];
export const step = (action: Action, from: State, to: State) => ({
  Validate: to.phase === 'refused' ? 'refuse an invalid batch' : 'capture the validated batch',
  Append: to.rawMismatch || to.invalidNormalized || to.brokerDecision || to.foreignSeq ? 'fold invalid signal data' : 'fold the captured signals',
  Done: 'finish',
})[action] ?? null;
