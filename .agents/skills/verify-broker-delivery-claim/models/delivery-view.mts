type State = {
	readonly phase: 'ready' | 'validating' | 'submitting' | 'done' | 'uncertain';
};
type Action = 'Start' | 'Dispatch' | 'Decline' | 'Succeed' | 'Uncertain' | 'RetryUnsafe' | 'Expire' | 'Revoke' | 'Done';
export const title = 'Deliver an issued broker receipt';
export const state = (v: State) => ({ready:'Receipt ready for delivery',validating:'Receipt and quote being checked',submitting:'Delivery submitted; result pending',done:'Delivery accepted',uncertain:'Delivery outcome requires reconciliation'})[v.phase];
export const step = (action: Action) => ({Start:'check the issued receipt',Dispatch:'submit delivery',Decline:'refuse stale evidence',Succeed:'record acceptance',Uncertain:'submission outcome is uncertain',RetryUnsafe:'retry without reconciliation',Expire:'quote expires',Revoke:'approved context changes',Done:'finish'})[action] ?? action;
