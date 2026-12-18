export interface RoutingFact<T = unknown> {
	type: string;
	data: T;
}

export interface RoutingLedgerView {
	readonly view: "CreditLedgerView";
	readonly seq: number;
	readonly accounts: readonly unknown[];
}

export interface RoutingDispatchCandidate {
	readonly id: string;
	readonly providerId: string;
	readonly category: "traffic-backend";
	readonly listUnitCost: number;
	readonly switchingCost: number;
}

export interface RoutingDispatchHysteresis {
	incumbentProviderId: string;
	minimumSavings: number;
	dwellWindow: string;
	observedAt: string;
	challengerProviderId?: string;
	savingsSince?: string;
}

export interface RoutingDispatchRequest {
	candidates: RoutingDispatchCandidate[];
	category: "traffic-backend";
	dispatchId: string;
	units: number;
	ledgerView: RoutingLedgerView;
	incumbentProviderId: string;
	hysteresis?: RoutingDispatchHysteresis;
}

export type RoutingDispatchDecision =
	| Readonly<{ ok: false; reason?: string | null | undefined }>
	| Readonly<{
			ok: true;
			selectedProvider: string;
			dispatchEvent: RoutingFact;
			ranking: readonly Readonly<{
				providerId: string;
				eligible?: boolean | undefined;
			}>[];
			hysteresis: Readonly<{
				rawWinner?: string | null | undefined;
				savings?: number | undefined;
			}>;
	  }>;

export type RoutingDispatch = (
	request: RoutingDispatchRequest,
) => RoutingDispatchDecision;
