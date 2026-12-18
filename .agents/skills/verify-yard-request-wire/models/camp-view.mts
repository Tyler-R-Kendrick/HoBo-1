type State = {
  readonly boundary: string;
  readonly idState: string;
  readonly layoutState: string;
  readonly mode: string;
  readonly phase: 'received' | 'refused' | 'accepted';
};
type Action = 'Validate' | 'Done';
export const title = 'Check Camp identity and requirements at the wire boundary';
const invalid = (v: State) => v.idState === 'blank' || (v.mode === 'exact' && v.idState === 'absent') || v.layoutState !== 'valid';
export const state = (v: State) => ({
  received: v.boundary === 'decoder' ? 'Binary request received' : 'CUE request received',
  refused: 'Invalid Camp request refused',
  accepted: invalid(v) ? 'Invalid Camp request accepted' : 'Valid Camp request accepted',
})[v.phase];
export const step = (action: Action, from: State, to: State) => ({
  Validate: to.phase === 'refused' ? 'refuse invalid Camp input' : invalid(to) ? 'accept invalid Camp input' : 'accept valid Camp input',
  Done: 'finish',
})[action] ?? null;
