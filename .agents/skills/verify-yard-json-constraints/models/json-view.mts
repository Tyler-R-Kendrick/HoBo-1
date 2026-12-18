type State = {
  readonly matched: boolean;
  readonly phase: 'parse' | 'ready' | 'done';
};
type Action = 'Parse' | 'EditArray' | 'Match' | 'Done';
export const title = 'Preserve and match JSON placement properties';
export const state = (v: State) => ({
  parse: 'Placement properties received',
  ready: 'Properties captured',
  done: v.matched ? 'Yard property compatible' : 'Yard property conflicts',
})[v.phase];
export const step = (action: Action, from: State, to: State) => ({
  Parse: 'capture properties and labels',
  EditArray: 'caller changes captured properties',
  Match: to.matched ? 'accept equal or unconstrained properties' : 'refuse different properties',
  Done: 'finish',
})[action] ?? null;
