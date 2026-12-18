/**
 * Camp tiers: the standard segmentation of a workload into units that are
 * secured, deployed, and blast-radius-bounded as one.
 *
 */

import { isJsonString, type JsonValue } from "../json.js";

export const CAMP_TIERS = Object.freeze({
	edge: "edge",

	app: "app",

	data: "data",

	/**
	 * Workloads whose *input* is the risk: user file uploads, code execution,
	 * document/email parsing, anything running generated or unattested code.
	 *
	 * HoBo has a second, harder reason: ADR-0024 makes a microVM the
	 * non-overridable floor for AI-generated or unattested code. A tier that
	 * collects exactly those workloads gives that floor one place to be
	 * enforced rather than scattering it across `app`.
	 *
	 * Not in {@link DEFAULT_CAMP_TIERS}: a workload that runs no untrusted code
	 * should not provision a segment for it.
	 */
	untrusted: "untrusted",

	/**
	 * Operational surfaces kept off the workload's own path: build and deploy
	 * runners, bastion/jump access, log and metric collection, backup jobs.
	 *
	 * SE:04: "segment workload functional networks from operational networks."
	 * Separating them means an operational credential's blast radius is not the
	 * production data path.
	 *
	 * Not in {@link DEFAULT_CAMP_TIERS}: many workloads consume operations from
	 * a platform rather than running their own, and an empty `ops` Camp is a
	 * segment with nothing to contain.
	 */
	ops: "ops",
} as const);

export type CampTier = (typeof CAMP_TIERS)[keyof typeof CAMP_TIERS];

export const CAMP_TIER_ORDER: readonly CampTier[] = Object.freeze([
	CAMP_TIERS.edge,
	CAMP_TIERS.app,
	CAMP_TIERS.data,
	CAMP_TIERS.untrusted,
	CAMP_TIERS.ops,
]);

export const DEFAULT_CAMP_TIERS: readonly CampTier[] = Object.freeze([
	CAMP_TIERS.edge,
	CAMP_TIERS.app,
	CAMP_TIERS.data,
]);

export function isCampTier(value: JsonValue | undefined): value is CampTier {
	return (
		isJsonString(value) &&
		(CAMP_TIER_ORDER as readonly string[]).includes(value)
	);
}

/**
 * Which tiers a tier may open a connection *to*.
 *
 * This is the containment half of SE:04 — "the exit edge of a segment that
 * prevents lateral movement" — expressed as data so a Yard/Camp compiler can
 * derive rules from it rather than each provider adapter inventing its own.
 *
 * It is deliberately a DAG with no cycles and no upward edges: `data` never
 * calls `app`, and nothing calls `edge`. A store that calls back into business
 * logic is the inversion that makes a breach in `data` reach everything, and
 * the shape refuses to describe it.
 *
 * This says what is *reachable*, never what is *permitted without
 * authentication* — every hop still authenticates (ADR-0023). An absent edge is
 * a hard no; a present edge is "may be allowed, subject to policy".
 */
export const CAMP_TIER_EGRESS: Readonly<Record<CampTier, readonly CampTier[]>> =
	Object.freeze({
		edge: Object.freeze([CAMP_TIERS.app, CAMP_TIERS.untrusted]),
		untrusted: Object.freeze([]),
		app: Object.freeze([CAMP_TIERS.data, CAMP_TIERS.untrusted]),
		data: Object.freeze([]),
		ops: Object.freeze([
			CAMP_TIERS.edge,
			CAMP_TIERS.app,
			CAMP_TIERS.data,
			CAMP_TIERS.untrusted,
		]),
	});
