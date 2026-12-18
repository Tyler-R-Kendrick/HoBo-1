type State = {
	readonly phase: Readonly<Record<1, 'new' | 'pending' | 'held' | 'finalized'>>;
};
type Action = 'Reserve' | 'PlacementSuccess' | 'PlacementFailure' | 'Finalize' | 'Replay' | 'OutsideCharge' | 'BadEvidence' | 'RestoreEvidence' | 'Wait';
export const title = 'Authorize metered budget for a resolution';
export const state = (v: State) => ({new:'Waiting for authorization',pending:'Budget held while placing',held:'Resolution issued; budget held',finalized:'Final usage recorded'})[v.phase[1]];
export const step = (action: Action) => ({Reserve:'reserve the estimate [if evidence and budget permit]',PlacementSuccess:'issue the resolution',PlacementFailure:'release the new unused hold',Finalize:'record final usage',Replay:'reject the repeated resolution',OutsideCharge:'record other spend',BadEvidence:'detect incomplete meter evidence',RestoreEvidence:'restore meter evidence',Wait:'wait'})[action] ?? action;
