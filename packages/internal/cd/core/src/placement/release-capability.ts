import { toJson } from "@bufbuild/protobuf";
import {
	type ReleaseMemberRecord,
	ReleaseMemberRecordSchema,
} from "../_generated/cd_pb.js";
import { checkReleaseMemberRecord } from "../_generated/cue/release/parse.js";
import type { ReleaseMemberRecord as Member } from "../_generated/cue/release/types.js";
import type { CdContext } from "../ports.js";

const STORE_OPERATIONS = [
	"inspect",
	"adopt",
	"upload",
	"assign",
	"submit",
	"promote",
	"release",
	"pause",
	"resume",
	"halt",
	"complete",
] as const;
const SERVICE_OPERATIONS = [
	"inspect",
	"adopt",
	"stage",
	"deploy",
	"activate",
	"shift",
	"restore",
	"shift-back",
] as const;

export const RELEASE_CAPABILITY_CONFORMANCE = Object.freeze({
	static: [
		"inspect",
		"adopt",
		"upload",
		"stage",
		"publish",
		"promote",
		"deploy",
		"activate",
		"restore",
		"preview",
		"retire-preview",
	],
	service: SERVICE_OPERATIONS,
	native: ["inspect", "install", "stage", "activate", "restore"],
	oci: SERVICE_OPERATIONS,
	worker: [...SERVICE_OPERATIONS, "upload", "publish"],
	lambda: [...SERVICE_OPERATIONS, "upload", "publish"],
	desktop: ["inspect", "publish", "install", "halt"],
	ios: STORE_OPERATIONS,
	android: STORE_OPERATIONS,
	staged: [
		"inspect",
		"adopt",
		"promote",
		"restore",
		"preview",
		"retire-preview",
	],
	expo: ["inspect", "adopt", "promote", "restore", "halt"],
} as const satisfies Record<Member["type"], readonly string[]>);

for (const operations of Object.values(RELEASE_CAPABILITY_CONFORMANCE))
	Object.freeze(operations);

export type ReleaseOperation =
	(typeof RELEASE_CAPABILITY_CONFORMANCE)[Member["type"]][number];
const EXPOSURE_UNITS = [
	"requests",
	"users",
	"devices",
	"assignments",
	"unknown",
] as const;
const RECOVERY_ACTIONS = [
	"restore",
	"shift-back",
	"halt",
	"corrective-release",
	"unavailable",
] as const;
const ASSURANCES = ["identical-bytes", "provider-revision"] as const;
export type ReleaseExposureUnit = (typeof EXPOSURE_UNITS)[number];
export type ReleaseRecovery = (typeof RECOVERY_ACTIONS)[number];
type Assurance = (typeof ASSURANCES)[number];

const TARGET_FIELDS = [
	"app",
	"campId",
	"provider",
	"account",
	"project",
	"resourceId",
	"environment",
] as const;
export type ReleaseTarget = Readonly<
	Record<(typeof TARGET_FIELDS)[number], string>
>;

type Media = Readonly<{
	mediaType: string;
	runtime: string;
	approvalScope: string;
	recovery: ReleaseRecovery;
}>;

export type ReleaseCapability = Media &
	Readonly<{
		type: Member["type"];
		operation: ReleaseOperation;
		subject: "content" | "revision";
		os: Member["os"];
		arch: Member["arch"];
		unit: ReleaseExposureUnit;
		percentages: readonly number[];
		assurance: Assurance | "rebuild" | "unknown";
	}>;

export type ReleaseCapabilityRequest = Media &
	Readonly<{
		target: ReleaseTarget;
		member: ReleaseMemberRecord;
		operation: string;
		exposure: Readonly<{ unit: ReleaseExposureUnit; percent: number }>;
		assurance: Assurance;
	}>;

export type ReleaseCapabilityProbe = Readonly<{
	tenant: string;
	target: ReleaseTarget;
	revision: string;
	observedAt: number;
	expiresAt: number;
	actions: readonly ReleaseCapability[];
}>;

const REMEDIATION = {
	WRONG_TARGET:
		"Select the authenticated account, project and resource bound to this release.",
	UNSUPPORTED:
		"Choose an advertised operation and an exact supported exposure step.",
	INCOMPATIBLE: "Choose a compatible member, media type, platform and runtime.",
	APPROVAL_REQUIRED: "Obtain approval for this action's exact scope.",
	BUILD_REQUIRED: "Supply completed output that can be reused without a build.",
	RECOVERY_UNAVAILABLE:
		"Review the recovery operation supported by this exact target.",
	UNTRUSTED_PUBLISHER:
		"Provide independent evidence for the required content identity.",
} as const;

function blocked(reason: keyof typeof REMEDIATION) {
	return {
		state: "blocked",
		reason,
		remediation: REMEDIATION[reason],
	} as const;
}
const insufficient = Object.freeze({
	state: "unknown",
	reason: "INSUFFICIENT_EVIDENCE",
	remediation: "Refresh the authenticated capability probe before planning.",
} as const);

export type ReleaseCapabilityDecision =
	| ReturnType<typeof blocked>
	| typeof insufficient
	| Readonly<{
			state: "eligible";
			reason: "ELIGIBLE";
			remediation: "";
			capabilityRevision: string;
			recovery: ReleaseRecovery;
	  }>;

function checkedMember(member: ReleaseMemberRecord) {
	try {
		if (
			member.$unknown?.length ||
			(member.subject.case === "revision" &&
				member.subject.value.$unknown?.length)
		)
			return;
		const result = checkReleaseMemberRecord(
			toJson(ReleaseMemberRecordSchema, member),
		);
		if (result.ok) return result.value;
	} catch {
		return;
	}
}

export function evaluateReleaseCapability(
	request: ReleaseCapabilityRequest,
	probe: ReleaseCapabilityProbe | undefined,
	ctx: CdContext,
): ReleaseCapabilityDecision {
	if (!probe) return insufficient;
	const {
		target,
		operation,
		runtime,
		mediaType,
		approvalScope,
		exposure,
		recovery,
		assurance,
	} = request;
	if (
		!target ||
		!probe.target ||
		!ctx.tenant?.trim() ||
		ctx.tenant !== probe.tenant ||
		TARGET_FIELDS.some(
			(key) => !target[key]?.trim() || target[key] !== probe.target[key],
		)
	)
		return blocked("WRONG_TARGET");
	const now = ctx.now();
	if (
		!probe.revision?.trim() ||
		![now, probe.observedAt, probe.expiresAt].every(Number.isSafeInteger) ||
		probe.observedAt > now ||
		now >= probe.expiresAt ||
		!probe.actions
	)
		return insufficient;
	const member = checkedMember(request.member);
	if (!member || !mediaType?.trim() || !runtime?.trim())
		return blocked("INCOMPATIBLE");
	if ("revision" in member) {
		const { provider, account, project } = member.revision;
		if (
			provider !== target.provider ||
			account !== target.account ||
			project !== target.project
		)
			return blocked("WRONG_TARGET");
		if (assurance === "identical-bytes") return blocked("UNTRUSTED_PUBLISHER");
	}
	const allowed: readonly string[] =
		RELEASE_CAPABILITY_CONFORMANCE[member.type];
	if (!allowed.includes(operation)) return blocked("UNSUPPORTED");
	const subject = "content" in member ? "content" : "revision";
	const actions = probe.actions.filter(
		(action) =>
			action.type === member.type &&
			action.subject === subject &&
			action.operation === operation,
	);
	if (!actions.length) return blocked("UNSUPPORTED");
	const compatible = actions.filter(
		(action) =>
			action.os === member.os &&
			action.arch === member.arch &&
			action.mediaType === mediaType &&
			action.runtime === runtime,
	);
	if (!compatible.length) return blocked("INCOMPATIBLE");
	const scoped = compatible.filter(
		(action) => approvalScope?.trim() && action.approvalScope === approvalScope,
	);
	if (!scoped.length) return blocked("APPROVAL_REQUIRED");
	if (!exposure || !EXPOSURE_UNITS.includes(exposure.unit))
		return blocked("UNSUPPORTED");
	const { percent, unit } = exposure;
	if (
		!Number.isFinite(percent) ||
		percent <= 0 ||
		percent > 100 ||
		(unit === "unknown" && percent !== 100)
	)
		return blocked("UNSUPPORTED");
	const exposureMatches = scoped.filter(
		(action) => action.unit === unit && action.percentages?.includes(percent),
	);
	if (!exposureMatches.length) return blocked("UNSUPPORTED");
	if (!RECOVERY_ACTIONS.includes(recovery))
		return blocked("RECOVERY_UNAVAILABLE");
	const matching = exposureMatches.filter(
		(action) => action.recovery === recovery,
	);
	if (!matching.length) return blocked("RECOVERY_UNAVAILABLE");
	if (matching.some((action) => action.assurance === "rebuild"))
		return blocked("BUILD_REQUIRED");
	if (matching.some((action) => action.assurance === "unknown"))
		return insufficient;
	if (
		!ASSURANCES.includes(assurance) ||
		!matching.every((action) => action.assurance === assurance)
	)
		return blocked("UNTRUSTED_PUBLISHER");
	return {
		state: "eligible",
		reason: "ELIGIBLE",
		remediation: "",
		recovery,
		capabilityRevision: probe.revision,
	};
}
