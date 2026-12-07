export type RunnerBinding =
	| "inject"
	/** The provider brings the runner; the job must ask for the provider's label. */
	| "label";

export type RunnerBilling =
	| "per-minute-ceil"
	/** Metered by the second; no rounding to the minute. */
	| "per-second";

export type PublicRepositorySupport =
	| "yes"
	/** Off until the owner turns it on at the provider. */
	| "opt-in"
	| "no";

export type RunnerIsolation =
	| "vm"
	/** A container whose system calls go to a user-space kernel, not the host's. */
	| "sandboxed-container"
	/** A container on a kernel it shares with other containers. */
	| "container";

export type RunnerArchitecture = "x64" | "arm64";

export type RunnerCapabilities = Readonly<{
	isolation: RunnerIsolation;
	architectures?: readonly RunnerArchitecture[];

	maxRuntimeMinutes?: number;

	maxMachine?: Readonly<{ vcpus: number; memoryGb: number }>;

	customImage: boolean;

	outboundInternet: boolean;

	egressControl: boolean;

	selfHostable: boolean;

	source: string;
}>;

export type RunnerFinancialModel = Readonly<{
	id: string;

	provider: string;
	displayName: string;
	binding: RunnerBinding;

	runsOn: string;
	machine: Readonly<{ vcpus: number; memoryGb: number }>;

	usdPerMinute: string;
	billing: RunnerBilling;

	monthlyFeeUsd?: string;

	monthlyFreeMinutes?: string;

	concurrency?: number;
	eligibility: Readonly<{
		publicRepositories: PublicRepositorySupport;
		privateRepositories: boolean;

		organizationOnly: boolean;

		docker: boolean;

		forkPullRequests: boolean;

		isolated: boolean;
	}>;

	capabilities?: RunnerCapabilities;
	evidence: Readonly<{
		source: string;
		observedAt: string;
		validUntil: string;

		derived: boolean;
		note: string;
	}>;
}>;

export type HostedListRate = Readonly<{
	vcpus: number;
	label: string;
	usdPerMinute: string;
	billing: RunnerBilling;
	derived: boolean;
}>;

export type HostedListPrice =
	| Readonly<{
			kind: "priced";
			provider: string;
			rates: readonly HostedListRate[];
			source: string;
			observedAt: string;
			validUntil: string;
			note: string;
	  }>
	| Readonly<{
			kind: "unpriced";
			provider: string;
			reason: string;
			source: string;
			observedAt: string;
	  }>;

export type RunnerOfferIdentity = Readonly<{
	provider: string;
	backend: string;
	runsOn: string;
}>;

export interface RunnerOfferCatalog {
	readonly models: readonly RunnerFinancialModel[];
	modelForOffer(offer: RunnerOfferIdentity): RunnerFinancialModel | undefined;
}
