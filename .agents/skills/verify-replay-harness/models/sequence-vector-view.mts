type State = {
  readonly history: readonly { readonly stream: string; readonly seq: number }[];
  readonly phase: string;
};
type Action = 'Add' | 'Select' | 'Done';
export const title = 'Build and use replay sequence boundaries';
export const state = (v: State) => {
  const selected = v.phase === 'selected';
  if (Object.keys(v.history).length === 0) return selected ? 'Own target entries selected' : 'No events recorded';
  return selected ? 'Events recorded and own target selected' : 'Events recorded';
};
export const step = (action: Action) => ({ Add: 'record a stream sequence', Select: 'select own target entries', Done: 'wait' })[action] ?? action;
