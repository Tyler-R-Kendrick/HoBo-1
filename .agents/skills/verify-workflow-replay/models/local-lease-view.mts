type Worker = 'first' | 'retry';
type State = {
  readonly owner: Worker | 'none';
  readonly pending: Readonly<Record<Worker, boolean>>;
  readonly phase: Readonly<Record<Worker, 'idle' | 'running' | 'returned'>>;
};
type Action = 'Start' | 'BeginCommand' | 'FinishParent' | 'DrainCommand' | 'Done';
export const title = 'Coordinate local workflow executions';
export const state = (v: State) => {
  if (v.owner === 'none') return 'Run available for execution';
  if (v.phase[v.owner] === 'returned') return 'Parent exited while command is pending';
  if (v.pending[v.owner]) return 'Execution has an active command';
  return 'Execution owns local fence';
};
export const step = (action: Action) => ({ Start: 'claim run', BeginCommand: 'start durable command', FinishParent: 'parent exits', DrainCommand: 'command settles', Done: 'wait' })[action] ?? action;
