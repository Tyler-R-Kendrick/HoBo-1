import type { FinancialExpectation } from "@hobo/iac-alchemy-contracts/port";
import type { IacFinancialExpectation } from "../../../../economics/broker/src/iac-financial-services.js";
import type { IacRoutingExpectation } from "../../../../economics/dispatcher/src/iac-target-routing.js";
import type { UnpricedIacExpectation } from "../../../../economics/dispatcher/src/iac-unpriced-routing.js";

type Assert<T extends true> = T;
type Assignable<From, To> = [From] extends [To] ? true : false;
type Priced = Extract<FinancialExpectation, { kind: "priced" }>;
type Unpriced = Extract<FinancialExpectation, { kind: "unpriced" }>;

export type RankedSelectionCanEnterProvider = Assert<
	Assignable<IacRoutingExpectation, Priced>
>;
export type ProviderPricedSelectionCanEnterBroker = Assert<
	Assignable<Priced, IacFinancialExpectation>
>;
export type BrokerPricedSelectionCanEnterProvider = Assert<
	Assignable<Extract<IacFinancialExpectation, { kind: "priced" }>, Priced>
>;
export type UnpricedSelectionCanEnterProvider = Assert<
	Assignable<UnpricedIacExpectation, Unpriced>
>;
export type ProviderUnpricedSelectionCanEnterDispatcher = Assert<
	Assignable<Unpriced, UnpricedIacExpectation>
>;
export type ProviderUnpricedSelectionCanEnterBroker = Assert<
	Assignable<Unpriced, IacFinancialExpectation>
>;
export type BrokerUnpricedSelectionCanEnterProvider = Assert<
	Assignable<Extract<IacFinancialExpectation, { kind: "unpriced" }>, Unpriced>
>;
export type MissingPricedModeIsRejected = Assert<
	Assignable<Omit<Priced, "kind">, FinancialExpectation> extends false
		? true
		: false
>;
export type BrokerRejectsMissingPricedMode = Assert<
	Assignable<Omit<Priced, "kind">, IacFinancialExpectation> extends false
		? true
		: false
>;
