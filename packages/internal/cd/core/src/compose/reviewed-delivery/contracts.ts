import type { ReleaseActionRequest } from "../../_generated/cue/release_actions/types.js";
import type { ReleaseDecision, ReleaseDispatch } from "../../authz/release.js";
import type { ReleaseLedger } from "../../freight/release-journal.js";
import type { ReleaseCapability } from "../../placement/release-capability.js";
import type {
	CdAuthorizer,
	CdBase,
	CdContext,
	DesiredStateReader,
	Digest,
	Outcome,
} from "../../ports.js";
import type { ReleaseCompatibilityEvidence } from "../../promotion/release-compatibility.js";
import type {
	ReleasePlanAssignment,
	ReleasePlanInput,
	ReviewedPlan,
} from "../../promotion/release-plan.js";
import type { OperationRef } from "../../reconcile/release-operations.js";
import type {
	ReleaseControllerPorts,
	ReleaseProgress,
	ReleaseStepPolicy,
	ReleaseStepProvider,
} from "../../rollout/release-controller.js";
import type {
	ReleaseActionIntent,
	ReleaseActionPorts,
	ReleaseActionRole,
	ReleaseActionSubject,
} from "../../service/release-actions.js";
import type {
	ReleaseReadDetails,
	ReleaseReadSubject,
} from "../../service/release-views.js";
import type { ReleaseHealthObservation } from "../../verification/release-health.js";
import type { ReleaseMode } from "../release-enable.js";
import type { ReleaseUpgradeInput } from "../release-upgrade.js";
import type { ReleaseCutover } from "./cutover.js";

type Observation = Pick<
	ReleaseHealthObservation,
	| "revision"
	| "numerator"
	| "denominator"
	| "windowStart"
	| "windowEnd"
	| "observedAt"
	| "baseline"
> &
	Readonly<{
		operationId: string;
		state?: "available" | "pending" | "paused";
		evidenceDigest: string;
	}>;
type Gate = Readonly<{
	administrator: string;
	allowed: boolean;
	approvals: string;
	approvedAt: number;
	change?: Readonly<{
		mode: ReleaseMode;
		approval: string;
		approver: string;
		proposer: string;
		comparison?: string;
		approvedAt: number;
		expiresAt: number;
	}>;
	credentialsReady: boolean;
	expectedRevision: string;
	observedRevision: string;
	expiresAt: number;
	generation: number;
	legacyDigest: string;
	recovery: string;
	retention: string;
	version: number;
	writers: readonly Readonly<{ version: number; drained: boolean }>[];
}>;

export type DeliveryInput = ReleaseCompatibilityEvidence &
	Pick<
		ReleasePlanAssignment,
		"memberKey" | "costMinor" | "approvalScope" | "mediaType" | "runtime"
	> &
	Pick<ReleaseCapability, "os" | "arch"> &
	Readonly<{
		releaseId: string;
		generation: number;
		revision: string;
		credentialRef: string;
		sourceEvidence: string;
		capabilityRevision: string;
		secretVersion: string;
		healthSource: string;
		policyDigest: string;
		currency: string;
		ceilingMinor: number;
		originHold?: string;
		dependsOn?: readonly string[];
		required?: boolean;
		independent?: boolean;
		canaryPercent?: 5 | 25 | 100;
		windowOpen: boolean;
		rollbackHeld: boolean;
		observation?: Observation;
		history?: readonly Observation[];
		gate?: Gate;
		quote: Readonly<{
			costMinor: number;
			reservedMinor: number;
			currency: string;
			expiresAt: number;
		}>;
	}>;

export type DeliveryDestination = Pick<
	ReleaseCapability,
	"type" | "operation" | "subject"
> &
	Readonly<{
		configDigest: Digest;
		assignmentPolicy?: readonly string[] | undefined;
		hostedRestore?:
			| Readonly<{ priorOperationId: string; currentOperationId: string }>
			| undefined;
	}> &
	(
		| Readonly<{ native: object; hosted?: undefined; yard?: undefined }>
		| Readonly<{ hosted: object; native?: undefined; yard?: undefined }>
		| Readonly<{ yard: object; native?: undefined; hosted?: undefined }>
	);
export type DeliveryYard = Readonly<{
	configDigest: Digest;
	campId: string;
	freightId: string;
	base?:
		| Readonly<{ campId: string; setId: string; freightId: string }>
		| undefined;
	restore?: string | undefined;
}>;

type Hosted = Pick<ReleaseControllerPorts, "provider" | "observe">;
type Schedule = Readonly<{
	plan: ReviewedPlan;
	policies: ReadonlyMap<string, ReleaseStepPolicy>;
	hosted?: Hosted & Readonly<{ stepIds: readonly string[] }>;
}>;
export type DeliveryHost = Readonly<{
	cd: Readonly<{
		scope: Readonly<{ base: CdBase }>;
		releases: Pick<ReleaseLedger, "get" | "isEligible" | "list">;
		desired: DesiredStateReader;
		authorizer: CdAuthorizer;
	}>;
	ctx: CdContext;
	store: ReleaseControllerPorts["store"];
	hostedRelease?: (plan: ReviewedPlan) => Hosted;
	nativeRelease?: (
		schedule: Schedule,
		ctx: CdContext,
	) => Promise<Outcome<ReleaseProgress>>;
}>;

export type DeliveryActions = Pick<
	ReleaseActionPorts,
	"current" | "authorize" | "providerEvidence" | "decisions" | "proposals"
> &
	Readonly<{
		controller: ReleaseActionPorts["controller"] & {
			admit(
				command: ReleaseActionIntent,
				ctx: CdContext,
			): Promise<Outcome<readonly Digest[]>>;
		};
	}>;

export type DeliveryGraphPolicy<Input extends DeliveryInput> = Readonly<{
	canary?(input: Input, previous: Input | undefined): boolean;
	scope?(input: Input): string | undefined;
}>;

export type ReviewedDeliveryPorts<
	Input extends DeliveryInput = DeliveryInput,
	Destination extends DeliveryDestination = DeliveryDestination,
	Yard extends DeliveryYard = DeliveryYard,
> = Readonly<{
	tenant: string;
	initial: readonly Input[];
	graph?: DeliveryGraphPolicy<Input>;
	read(): Promise<readonly Input[] | undefined>;
	destination(input: Input): Destination;
	hostedReceipt?(
		operationId: Digest,
		ctx: CdContext,
	): Promise<
		| Readonly<{
				operationId: string;
				requestDigest: string;
				targetId: string;
				memberKey: string;
				provider: string;
				plannedId: string;
				remoteReceipt: string;
				observedVersion: string;
		  }>
		| undefined
	>;
	verify(input: Input, initial: Input, ctx: CdContext): Promise<void>;
	validate(
		input: Input,
		provider: Destination,
		step: ReviewedPlan["assignments"][number],
	): void;
	granted(
		tenant: string,
		app: string,
		principal: CdContext["principal"],
		role: Exclude<ReleaseActionRole, "reader">,
		now: number,
	): Promise<boolean>;
	inventory?: (
		subject: ReleaseActionSubject,
		ctx: CdContext,
	) => Promise<
		| Readonly<{
				tenant: string;
				stateVersion: string;
				observed: NonNullable<ReleaseReadDetails["observed"]>;
				promotions: readonly Digest[];
		  }>
		| undefined
	>;
	verifyNormalized: NonNullable<ReleaseUpgradeInput["verifyNormalized"]>;
	yard?: Readonly<{
		review(input: Input, ctx: CdContext): Promise<Yard>;
		head(
			yard: Yard,
			key: Digest,
			ctx: CdContext,
		): Promise<Readonly<{ setId: string }> | undefined>;
		provider(
			yard: Yard,
			key: Digest,
			operation: Readonly<{ operationId: Digest; configDigest: Digest }>,
			recheck: (ref: OperationRef, ctx: CdContext) => Promise<boolean>,
		): ReleaseStepProvider;
	}>;
}>;

export type DeliveryNode<
	Input extends DeliveryInput = DeliveryInput,
	Destination extends DeliveryDestination = DeliveryDestination,
	Yard extends DeliveryYard = DeliveryYard,
> = Readonly<{
	input: Input;
	provider: Destination;
	yard: Yard | undefined;
	applied: Readonly<{ setId: string }> | undefined;
	key: Digest;
	step: ReviewedPlan["assignments"][number];
	reference: Pick<
		ReleaseDispatch,
		"stepId" | "operation" | "plan" | "targetId" | "costMinor"
	>;
	policy: ReleaseStepPolicy;
	compatibility: ReleaseCompatibilityEvidence;
	operationId: Digest;
}>;

export type DeliveryReview<
	Input extends DeliveryInput = DeliveryInput,
	Destination extends DeliveryDestination = DeliveryDestination,
	Yard extends DeliveryYard = DeliveryYard,
> = DeliveryNode<Input, Destination, Yard> &
	Readonly<{
		nodes: readonly DeliveryNode<Input, Destination, Yard>[];
		plan: ReviewedPlan;
		inspect: ReleasePlanInput;
	}>;

export type ReviewedDelivery<
	Input extends DeliveryInput = DeliveryInput,
	Destination extends DeliveryDestination = DeliveryDestination,
	Yard extends DeliveryYard = DeliveryYard,
> = Readonly<{
	bind(instance: DeliveryHost): DeliveryActions;
	authority: Omit<
		ReleaseControllerPorts,
		"tenant" | "store" | "observe" | "provider"
	>;
	cutover: ReleaseCutover;
	current(ctx: CdContext): Promise<DeliveryReview<Input, Destination, Yard>>;
	running(
		step: ReviewedPlan["assignments"][number],
		ctx: CdContext,
	): Promise<DeliveryReview<Input, Destination, Yard>>;
	select(
		review: DeliveryReview<Input, Destination, Yard>,
		stepId: string,
	): DeliveryReview<Input, Destination, Yard>;
	report(
		node: DeliveryNode<Input, Destination, Yard>,
	): ReleaseHealthObservation[];
	authorizeProvider(
		request: ReleaseDispatch,
		operation: OperationRef,
		ctx: CdContext,
	): Promise<ReleaseDecision>;
	reprice(
		request: ReleaseActionRequest,
		ctx: CdContext,
	): Promise<
		| Readonly<{
				planDigest: Digest;
				costMinor: number;
				ceilingMinor: number;
				currency: string;
				reviewedCurrency: string;
		  }>
		| undefined
	>;
	details(
		subject: ReleaseReadSubject,
		ctx: CdContext,
	): Promise<ReleaseReadDetails | undefined>;
}>;
