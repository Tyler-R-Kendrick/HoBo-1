import {
	containsProviderCredential,
	EMBEDDED_ACCESS_CREDENTIAL,
} from "@hobo/secrets-locators/credential-patterns";
import { sha256Digest } from "../artifacts/digest.js";
import { canonicalJson } from "../freight/canonical.js";
import { isJsonString, jsonOf } from "../freight/json.js";
import { refuse } from "../freight/reasons.js";
import type { CdContext, Digest, Outcome } from "../ports.js";
import { compareSemver, parseSemver } from "../sources/selection.js";
import {
	inspectReleasePlan,
	type ReleasePlanAssignment,
	type ReleasePlanInput,
	type ReviewedPlan,
} from "./release-plan.js";

export type SchemaRange = Readonly<{ min: number; max: number }>;

export type DependencyCompatibility = Readonly<{
	dependency: string;
	supportedClients: Readonly<{ min: string; max: string }>;
	oldestActiveClient: string;
	proposedClient: string;
	currentSchema: number;
	proposedSchema: number;
	migration: "none" | "expand" | "contract" | "destructive";
	compatibilityClosed: boolean;
	recoverySchema: SchemaRange;
}>;

type Scope = Pick<
	ReleasePlanAssignment,
	"stepId" | "target" | "predecessorId" | "stateVersion"
>;
export type ReleaseCompatibilityEvidence = Scope &
	Readonly<{
		tenant: string;
		observedAt: number;
		expiresAt: number;
		dependencies: readonly DependencyCompatibility[];
	}>;

export type CompatibleReleasePlanInput = Omit<ReleasePlanInput, "assignments"> &
	Readonly<{
		assignments: readonly (Omit<
			ReleasePlanInput["assignments"][number],
			"compatibilityDigest"
		> & {
			readonly compatibility: ReleaseCompatibilityEvidence;
		})[];
	}>;

export type ReleaseCompatibility = Readonly<{
	compatibilityDigest: Digest;
	expiresAt: number;
	recovery: Readonly<{
		predecessorId: string;
		restoreDatabase: false;
		requirements: readonly Readonly<{
			dependency: string;
			schema: SchemaRange;
		}>[];
	}>;
}>;

function version(text: string) {
	if (
		!isJsonString(text) ||
		text.length > 128 ||
		!/^\d+\.\d+(?:\.\d+)?$/u.test(text)
	)
		return;
	return parseSemver(text.split(".").length === 2 ? `${text}.0` : text);
}

function nonnegativeInteger(value: number) {
	return Number.isSafeInteger(value) && value >= 0;
}

function incompatible(subject: string, message: string, remediation: string) {
	return refuse("INCOMPATIBLE", message, remediation, subject);
}

function checkDependency(
	input: DependencyCompatibility,
): Outcome<DependencyCompatibility> {
	const {
		dependency,
		supportedClients,
		oldestActiveClient,
		proposedClient,
		currentSchema,
		proposedSchema,
		migration,
		compatibilityClosed,
		recoverySchema,
	} = input;
	const min = version(supportedClients?.min),
		max = version(supportedClients?.max);
	const oldest = version(oldestActiveClient),
		proposed = version(proposedClient);
	if (!min || !max || !oldest || !proposed || compareSemver(min, max) > 0)
		return incompatible(
			dependency,
			"Required client compatibility is unknown or contradictory",
			"Refresh the supported interval and the oldest active and proposed client versions",
		);
	if (
		[oldest, proposed].some(
			(client) =>
				compareSemver(client, min) < 0 || compareSemver(client, max) > 0,
		)
	)
		return incompatible(
			dependency,
			"The API does not support all active and proposed clients",
			"Keep the old API available until all dependent clients have updated",
		);
	if (
		![
			currentSchema,
			proposedSchema,
			recoverySchema?.min,
			recoverySchema?.max,
		].every(nonnegativeInteger) ||
		recoverySchema.min > recoverySchema.max ||
		!["none", "expand", "contract", "destructive"].includes(migration) ||
		(compatibilityClosed !== true && compatibilityClosed !== false) ||
		proposedSchema < currentSchema ||
		(migration === "none") !== (proposedSchema === currentSchema)
	)
		return incompatible(
			dependency,
			"Schema evidence contradicts the proposed migration",
			"Refresh the current and proposed schema generations, migration class and recovery range",
		);
	if (
		(migration === "contract" || migration === "destructive") &&
		(!compatibilityClosed || compareSemver(oldest, proposed) < 0)
	)
		return incompatible(
			dependency,
			"Cleanup would break the active compatibility window",
			"Delay removal until the window closes and all old clients have retired",
		);
	if (currentSchema < recoverySchema.min || proposedSchema > recoverySchema.max)
		return incompatible(
			dependency,
			"The retained predecessor cannot run against the resulting schema",
			"Retain required data or provide a compatible recovery version before deployment",
		);
	return {
		ok: true,
		value: {
			dependency,
			supportedClients: {
				min: supportedClients.min,
				max: supportedClients.max,
			},
			oldestActiveClient,
			proposedClient,
			currentSchema,
			proposedSchema,
			migration,
			compatibilityClosed,
			recoverySchema: Object.freeze({
				min: recoverySchema.min,
				max: recoverySchema.max,
			}),
		},
	};
}

function sameScope(step: Scope, evidence: ReleaseCompatibilityEvidence) {
	const { target } = step;
	return (
		!!target &&
		!!evidence.target &&
		evidence.stepId === step.stepId &&
		evidence.predecessorId === step.predecessorId &&
		evidence.stateVersion === step.stateVersion &&
		evidence.target.app === target.app &&
		evidence.target.provider === target.provider &&
		evidence.target.project === target.project &&
		evidence.target.resourceId === target.resourceId &&
		evidence.target.account === target.account &&
		evidence.target.campId === target.campId &&
		evidence.target.environment === target.environment
	);
}

export function evaluateReleaseCompatibility(
	step: Scope & Pick<ReleasePlanAssignment, "dependencyIds">,
	evidence: ReleaseCompatibilityEvidence | undefined,
	ctx: CdContext,
): Outcome<ReleaseCompatibility> {
	const now = ctx.now();
	if (
		!evidence ||
		!ctx.tenant ||
		evidence.tenant !== ctx.tenant ||
		!sameScope(step, evidence) ||
		!nonnegativeInteger(now) ||
		!nonnegativeInteger(evidence.observedAt) ||
		!nonnegativeInteger(evidence.expiresAt) ||
		evidence.observedAt > now ||
		now >= evidence.expiresAt ||
		!Array.isArray(evidence.dependencies) ||
		!evidence.dependencies.length ||
		evidence.dependencies.length > 1024
	)
		return incompatible(
			step.stepId,
			"Compatibility evidence is missing, stale or outside this step",
			"Refresh dependencies for the selected target, predecessor and state version",
		);
	const dependencies: DependencyCompatibility[] = [];
	const seen = new Set<string>();
	for (const item of evidence.dependencies) {
		if (
			!item ||
			!isJsonString(item.dependency) ||
			!/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/u.test(item.dependency) ||
			containsProviderCredential(item.dependency) ||
			EMBEDDED_ACCESS_CREDENTIAL.test(item.dependency) ||
			seen.has(item.dependency)
		)
			return incompatible(
				step.stepId,
				"Compatibility dependency identity is ambiguous",
				"Supply exactly one evidence record per dependency",
			);
		seen.add(item.dependency);
		const checked = checkDependency(item);
		if (!checked.ok) return checked;
		dependencies.push(checked.value);
	}
	if (step.dependencyIds.some((id) => !seen.has(id)))
		return incompatible(
			step.stepId,
			"Required dependency compatibility is unknown",
			"Provide current client and schema evidence for every declared dependency",
		);
	dependencies.sort((left, right) =>
		left.dependency < right.dependency ? -1 : 1,
	);
	const { stepId, predecessorId, stateVersion, target } = step;
	const data = jsonOf({
		tenant: ctx.tenant,
		stepId,
		predecessorId,
		stateVersion,
		target,
		dependencies,
	});
	if (!data)
		return incompatible(
			stepId,
			"Unrepresentable compatibility evidence",
			"Refresh the exact dependency records",
		);
	const compatibilityDigest = sha256Digest(
		new TextEncoder().encode(`hobo.compatibility.v1\n${canonicalJson(data)}`),
	);
	const requirements = dependencies.map(({ dependency, recoverySchema }) =>
		Object.freeze({ dependency, schema: recoverySchema }),
	);
	return {
		ok: true,
		value: Object.freeze({
			compatibilityDigest,
			expiresAt: evidence.expiresAt,
			recovery: Object.freeze({
				predecessorId,
				restoreDatabase: false,
				requirements: Object.freeze(requirements),
			}),
		}),
	};
}

export function inspectCompatibleReleasePlan(
	input: CompatibleReleasePlanInput,
	ctx: CdContext,
): Outcome<ReviewedPlan> {
	const assignments: ReleasePlanInput["assignments"][number][] = [];
	for (const { compatibility, ...step } of input.assignments) {
		const result = evaluateReleaseCompatibility(step, compatibility, ctx);
		if (!result.ok) return result;
		assignments.push({
			...step,
			compatibilityDigest: result.value.compatibilityDigest,
		});
	}
	return inspectReleasePlan({ ...input, assignments }, ctx);
}

export function recheckReleaseCompatibility(
	step: ReleasePlanAssignment,
	evidence: ReleaseCompatibilityEvidence | undefined,
	ctx: CdContext,
): Outcome<ReleaseCompatibility> {
	const live = evaluateReleaseCompatibility(step, evidence, ctx);
	if (!live.ok) return live;
	if (live.value.compatibilityDigest !== step.compatibilityDigest)
		return refuse(
			"STALE_PLAN",
			"Dependency compatibility changed after review",
			"Review the refreshed dependency ranges and predecessor before dispatch",
			step.stepId,
		);
	return live;
}
