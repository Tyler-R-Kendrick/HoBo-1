type State = {
  readonly phase: 'binary' | 'unknown' | 'envelope' | 'amount' | 'selection' | 'identity' | 'digest-format' | 'parse-domain' | 'compare' | 'refused' | 'accepted';
};
type Action = 'Decode' | 'InspectUnknown' | 'InspectEnvelope' | 'InspectAmount' | 'InspectSelection' | 'InspectIdentity' | 'InspectDigestFormat' | 'ParseDomain' | 'Compare' | 'Done';
export const title = 'Carry complete placement work across the wire';
export const state = (v: State) => ({
  binary: 'Placement request received',
  unknown: 'Wire fields under review',
  envelope: 'Work snapshot under review',
  amount: 'Work snapshot under review',
  selection: 'Work snapshot under review',
  identity: 'Work snapshot under review',
  'digest-format': 'Request digest under review',
  'parse-domain': 'Request digest under review',
  compare: 'Request digest under review',
  refused: 'Placement request refused',
  accepted: 'Placement request accepted for authorization',
})[v.phase];
export const step = (action: Action, from: State, to: State) => ({
  Decode: to.phase === 'refused' ? 'refuse unreadable bytes' : 'read the request',
  InspectUnknown: to.phase === 'refused' ? 'refuse unknown fields' : 'inspect the work snapshot',
  InspectEnvelope: to.phase === 'refused' ? 'refuse missing work' : 'inspect the amount',
  InspectAmount: to.phase === 'refused' ? 'refuse an invalid amount' : 'inspect the selection',
  InspectSelection: to.phase === 'refused' ? 'refuse an invalid selection' : 'inspect the identity',
  InspectIdentity: to.phase === 'refused' ? 'refuse a missing identity' : 'inspect the digest',
  InspectDigestFormat: to.phase === 'refused' ? 'refuse an invalid digest' : 'compare the work',
  ParseDomain: to.phase === 'refused' ? 'refuse invalid parsed work' : 'compare the work',
  Compare: to.phase === 'refused' ? 'refuse inconsistent work' : 'accept the request for authorization',
  Done: 'finish',
})[action] ?? null;
