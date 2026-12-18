type State = {
 readonly cursor: number;
 readonly phase: string;
};
type Action = 'Consume' | 'Finish' | 'Done';
export const title = 'Replay recorded workflow sleeps';
export const state = (v: State) => {
 if (v.phase === 'accepted') return 'Recorded sleeps match';
 if (v.phase === 'rejected') return 'Replay rejected';
 return v.cursor === 0 ? 'Checking recorded sleeps' : 'Matching sleep consumed';
};
export const step = (action: Action) => ({
 Consume:'compare next sleep',
 Finish:'check for remaining sleeps',
 Done:'finish',
})[action] ?? action;
