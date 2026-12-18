type State = {
	readonly kind: string;
	readonly phase: 'ready' | 'accepted' | 'uncertain' | 'failed';
};
type Action = string;
export const title = 'Keep budget decisions closed after an uncertain commit';
export const state = (v: State) =>
	({
		ready: 'Budget change requested',
		accepted: 'Budget change acknowledged',
		uncertain: 'Commit uncertain, authority fenced',
		failed: 'Commit failed without acknowledgement',
	})[v.phase] ?? `Commit phase ${v.phase}`;
export const step = (action: Action, from: State, to: State) => {
	if (action === 'Commit') {
		if (from?.kind?.startsWith('throw-') || from?.kind?.startsWith('denial-')) {
			return 'commit throws';
		}
		if (to.phase === 'accepted') return 'commit completes';
		if (to.phase === 'uncertain') return 'commit returns an ambiguous result';
		if (to.phase === 'failed') return 'commit fails without acknowledgement';
		return 'commit remains unresolved';
	}
	if (action === 'Reuse') return 'reuse after uncertain or failed commit';
	if (action === 'CompletePending') return 'complete pending durability';
	return 'wait';
};