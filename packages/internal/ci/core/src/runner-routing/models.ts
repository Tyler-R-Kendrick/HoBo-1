/** How a job reaches the capacity. */
export type RunnerBinding =
	/** The relay starts a one-shot runner labelled for the job on this compute. */
	| "inject"
	/** The provider brings the runner; the job must ask for the provider's label. */
	| "label";

export type RunnerBilling =
	/** Each job is rounded up to a whole minute. */
	| "per-minute-ceil"
	/** Metered by the second; no rounding to the minute. */
	| "per-second";

export type PublicRepositorySupport =
	| "yes"
	/** Off until the owner turns it on at the provider. */
	| "opt-in"
	| "no";

/** What keeps one job's machine apart from the provider's other tenants. */
export type RunnerIsolation =
	/** A virtual machine with its own kernel; microVMs are virtual machines. */
	| "vm"
	/** A container whose system calls go to a user-space kernel, not the host's. */
	| "sandboxed-container"
	/** A container on a kernel it shares with other containers. */
	| "container";

export type RunnerArchitecture = "x64" | "arm64";

/**
 * What a provider's machine can and cannot do, as its vendor documents it.
 * `./balance.ts` refuses a job that asks for more than this; the rest is
 * printed on the providers page. An absent optional field means the vendor
 * publishes no figure, never that there is no limit.
 */
export type RunnerCapabilities = Readonly<{
	isolation: RunnerIsolation;
	architectures?: readonly RunnerArchitecture[];
	/** Longest one machine may run, in whole minutes. */
	maxRuntimeMinutes?: number;
	/** Largest machine one job can be given. */
	maxMachine?: Readonly<{ vcpus: number; memoryGb: number }>;
	/**
	 * The four flags below are true only where the vendor documents the
	 * ability. False covers both "documented as absent" and "not stated".
	 */
	/** The machine starts from an image the operator supplies. */
	customImage: boolean;
	/** The machine reaches the internet without extra setup. */
	outboundInternet: boolean;
	/** Outbound traffic can be limited to an allow list at the provider. */
	egressControl: boolean;
	/** The provider's software can run on the operator's own machines. */
	selfHostable: boolean;
	/** Vendor page the limits were read from. */
	source: string;
}>;

export type RunnerFinancialModel = Readonly<{
	id: string;
	/** `DesiredCiPolicy` provider kind this model prices. */
	provider: string;
	displayName: string;
	binding: RunnerBinding;
	/** Label the job asks for (label) or the runner registers with (inject). */
	runsOn: string;
	machine: Readonly<{ vcpus: number; memoryGb: number }>;
	/** Exact USD per runner minute for this machine class. */
	usdPerMinute: string;
	billing: RunnerBilling;
	/** Plan fee owed each month for having an account. Absent means none. */
	monthlyFeeUsd?: string;
	/** Minutes of this machine class included each month. Absent means none. */
	monthlyFreeMinutes?: string;
	/**
	 * The provider's own ceiling on jobs running at once. Absent means the
	 * provider publishes none, and only the budget bounds it.
	 */
	concurrency?: number;
	eligibility: Readonly<{
		publicRepositories: PublicRepositorySupport;
		privateRepositories: boolean;
		/** Serves repositories owned by an organization only. */
		organizationOnly: boolean;
		/** A job can use a Docker daemon. */
		docker: boolean;
		/** Jobs from forks may run here. */
		forkPullRequests: boolean;
		/**
		 * Every job gets a machine nothing else shares and that is discarded
		 * afterwards. Admission requires this for public repositories and pull
		 * requests; a shared cluster or a workstation does not qualify.
		 */
		isolated: boolean;
	}>;
	/**
	 * Documented limits of the machine. Absent for a model whose limits have
	 * not been read from the vendor; nothing is assumed in that case.
	 */
	capabilities?: RunnerCapabilities;
	evidence: Readonly<{
		source: string;
		observedAt: string;
		validUntil: string;
		/** The vendor prints no figure for this class; see `note`. */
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
