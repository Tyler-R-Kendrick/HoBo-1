import { createHash } from "node:crypto";
import type { JsonValue } from "@hobo/core";
import { cloneAsJson, isJsonObject } from "@hobo/core/json";
import {
	DEPLOYMENT_PLAN_SCHEMA,
	type DeploymentPlan,
	hashDeploymentPlan,
	type ResourcePlan,
} from "../plan-types.js";

export const RESOLVED_SET_SCHEMA = "hobo.resolved-deployment-set/v1" as const;

export type GatekeeperApproval = Readonly<{
	decision: "allow" | "allow-degraded";
	gatekeeperDecisionId: string;
	obligations: readonly string[];
	decidedAt: string;
}>;

export type MatchSelection = Readonly<{
	resource: string;
	providerId: string;
	port: string;
	rationale: string;
}>;

/**
 * Resolved Set: content-addressed plan + Gatekeeper approval + Matching winners.
 * Secret material is forbidden — only references may appear in resource outputs.
 */
export type ResolvedDeploymentSet = Readonly<{
	schemaVersion: typeof RESOLVED_SET_SCHEMA;
	setId: string;
	tenant: string;
	environment: string;
	campId: string;
	plan: DeploymentPlan;
	planHash: `sha256:${string}`;
	matches: readonly MatchSelection[];
	gatekeeper: GatekeeperApproval;
	/** Opaque secret references only (never plaintext values). */
	secretRefs: readonly string[];
	/** Progressive policy hints (optional; defaults applied by CD plane). */
	progressive?: Readonly<{
		flag?: string;
		stages?: readonly number[];
		traffic?: "flag-only" | "gateway-weighted";
		autoRollback?: boolean;
	}>;
	contentHash: `sha256:${string}`;
}>;

export function createResolvedDeploymentSet(input: {
	readonly tenant: string;
	readonly environment: string;
	readonly campId: string;
	readonly plan: DeploymentPlan;
	readonly matches: readonly MatchSelection[];
	readonly gatekeeper: GatekeeperApproval;
	readonly secretRefs?: readonly string[];
	readonly progressive?: ResolvedDeploymentSet["progressive"];
	readonly setId?: string;
}): ResolvedDeploymentSet {
	if (
		input.gatekeeper.decision !== "allow" &&
		input.gatekeeper.decision !== "allow-degraded"
	) {
		throw Object.assign(new Error("resolved set requires Gatekeeper allow"), {
			code: "set-not-approved",
		});
	}
	if (input.plan.schema !== DEPLOYMENT_PLAN_SCHEMA) {
		throw Object.assign(new Error("plan schema mismatch"), {
			code: "set-plan-schema",
		});
	}
	const planHash = hashDeploymentPlan(input.plan);
	const setId =
		input.setId ??
		`set_${createHash("sha256").update(planHash).digest("hex").slice(0, 12)}`;
	const body = {
		schemaVersion: RESOLVED_SET_SCHEMA,
		setId,
		tenant: input.tenant,
		environment: input.environment,
		campId: input.campId,
		plan: input.plan,
		planHash,
		matches: input.matches,
		gatekeeper: input.gatekeeper,
		secretRefs: Object.freeze([...(input.secretRefs ?? [])]),
		...(input.progressive !== undefined
			? { progressive: input.progressive }
			: undefined),
	};
	const contentHash = `sha256:${createHash("sha256")
		.update(stableStringify(cloneAsJson(body)))
		.digest("hex")}` as const;
	return Object.freeze({
		...body,
		matches: Object.freeze([...input.matches]),
		secretRefs: Object.freeze([...(input.secretRefs ?? [])]),
		contentHash,
	});
}

export function providerForResource(
	set: ResolvedDeploymentSet,
	resourceName: string,
): string {
	const match = set.matches.find((m) => m.resource === resourceName);
	if (match) return match.providerId;
	const planNode = set.plan.resources.find((r) => r.name === resourceName);
	return planNode?.provider ?? "unknown";
}

export function listResources(
	set: ResolvedDeploymentSet,
): readonly ResourcePlan[] {
	return set.plan.resources;
}

function stableStringify(value: JsonValue): string {
	if (value === null || !isJsonObject(value)) {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map(stableStringify).join(",")}]`;
	}
	const keys = Object.keys(value).sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}
