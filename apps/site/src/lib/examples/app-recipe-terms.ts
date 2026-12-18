import type { ExampleCatalogEntry, ExampleYard } from "./catalog-contract.js";
import type { DeployPlan } from "./policy-planner.js";
import {
	formatDeadline,
	type RecipeTerm,
	recipesForPrimitives,
	summarizeTerms,
} from "./recipe-terms.js";
import { isLocalWebsiteHost } from "./station-broker-client.js";
import type { DeployedStation } from "./station-registry.js";

export type { RecipeTerm };
export { formatDeadline, summarizeTerms };

/**
 * The Bindle primitives an example declares.
 *
 * `api` comes from serving routes at all; the rest come from the resources the
 * app asked for. Deliberately no default: an app that declares nothing matches
 * no recipe, rather than matching the least demanding one.
 */
export function primitivesForExample(
	example: ExampleCatalogEntry,
): readonly string[] {
	const primitives = new Set<string>();
	for (const resource of Object.values(example.runtime.resources)) {
		primitives.add(resource.kind);
	}
	if (example.runtime.routes.length > 0) primitives.add("api");
	return [...primitives].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Recipes that could deploy this app, best terms first. */
export function recipesForExample(
	example: ExampleCatalogEntry,
): readonly RecipeTerm[] {
	return [...recipesForPrimitives(primitivesForExample(example))].sort(
		compareByTerms,
	);
}

/**
 * Rank by what it costs the visitor, not by what it offers HoBo.
 *
 * Fewer ownership ceremonies first, then a longer deadline (more time to
 * complete them), then unsponsored before sponsored — an unsponsored
 * deployment owes nobody anything. Ties break on the id so the order is
 * stable across reloads.
 */
export function compareByTerms(a: RecipeTerm, b: RecipeTerm): number {
	if (a.claimActionCount !== b.claimActionCount) {
		return a.claimActionCount - b.claimActionCount;
	}
	const deadlineOf = (term: RecipeTerm) =>
		term.earliestClaimDeadlineMs ?? Number.POSITIVE_INFINITY;
	if (deadlineOf(a) !== deadlineOf(b)) return deadlineOf(b) - deadlineOf(a);
	if (a.sponsoredCostCapMinorUnits !== b.sponsoredCostCapMinorUnits) {
		return a.sponsoredCostCapMinorUnits - b.sponsoredCostCapMinorUnits;
	}
	return a.recipeId < b.recipeId ? -1 : a.recipeId > b.recipeId ? 1 : 0;
}

export type TermsRow = readonly [label: string, value: string];

/** The disclosure rows, in the order a visitor needs to read them. */
export function termsRows(term: RecipeTerm): readonly TermsRow[] {
	return [
		["providers", term.providerIds.join(", ")],
		[
			"claim actions",
			term.claimActionCount === 0
				? "none — nothing leaves this machine"
				: String(term.claimActionCount),
		],
		["claim deadline", formatDeadline(term.earliestClaimDeadlineMs)],
		["if unclaimed", term.cleanupPolicies.join(", ")],
		["credentials", term.credentialCustody],
		["state", term.persistence],
		[
			"paid by",
			term.bootstrapFunding === "sponsored"
				? `HoBo, capped at ${term.sponsoredCostCapMinorUnits} minor units`
				: "the provider's free tier",
		],
		["source", term.sourceDisclosure],
		[
			"you consent to",
			term.requiredConsents.length === 0
				? "nothing — no ownership changes hands"
				: term.requiredConsents.join(", "),
		],
	];
}

export const LOCAL_BROWSER_TERMS = {
	status: "active",
	summary: "Browser WASM · 0 claim actions · no sponsor",
	lead: "This app runs in this tab. Reloading the page or closing the preview clears the app’s data.",
	rows: [
		["lifetime", "Current preview"],
		["claim actions", "0"],
		["sponsor", "None"],
	],
	expiresAt: null,
} as const;

function blockedTerms(status: "expired" | "unavailable") {
	return {
		status,
		summary:
			status === "expired" ? "Station expired" : "Station terms unavailable",
		lead: "Deploy fresh stations in Pool, then review the terms again.",
		rows: [],
		expiresAt: null,
	} as const;
}

export function stationClaim(station: DeployedStation, now: number) {
	if (station.targetId === "browser-wasm") return null;
	if (
		!station.claimUrl &&
		!station.expiresAt &&
		(station.targetId === "webernetes" || station.targetId === "lakebed")
	) {
		const endpoint = URL.parse(station.endpointUrl ?? "");
		if (
			endpoint &&
			(endpoint.protocol === "http:" || endpoint.protocol === "https:") &&
			isLocalWebsiteHost(endpoint.hostname) &&
			endpoint.pathname === `/stations/${encodeURIComponent(station.id)}`
		)
			return null;
	}
	const expiresAt = Date.parse(station.expiresAt ?? "");
	const link = URL.parse(station.claimUrl ?? "");
	if (
		!Number.isFinite(expiresAt) ||
		!link ||
		link.username ||
		link.password ||
		(link.protocol !== "https:" &&
			!(link.protocol === "http:" && isLocalWebsiteHost(link.hostname)))
	) {
		return "unavailable";
	}
	if (expiresAt <= now) return "expired";
	return { url: link.href, expiresAt };
}

export function termsForDeployment(
	yards: readonly ExampleYard[],
	plan: DeployPlan,
	stations: readonly DeployedStation[],
	now = Date.now(),
) {
	if (plan.provision.length === 0) return blockedTerms("unavailable");
	const rows: TermsRow[] = [];
	let expiresAt: number | null = null;
	let actions = 0;
	for (const { target } of plan.provision) {
		const matches = (yard: ExampleYard) =>
			yard.id === target.yardId &&
			yard.targetId === target.id &&
			yard.providerId === target.providerId;
		const station = stations.find(
			(entry) =>
				entry.yardId === target.yardId &&
				entry.targetId === target.id &&
				entry.providerId === target.providerId,
		);
		if (!station || !yards.some(matches)) return blockedTerms("unavailable");
		const claim = stationClaim(station, now);
		if (claim === "unavailable" || claim === "expired")
			return blockedTerms(claim);
		if (!claim) {
			if (target.id === "browser-wasm" && plan.provision.length === 1)
				return LOCAL_BROWSER_TERMS;
			rows.push([
				target.providerId,
				target.id === "browser-wasm"
					? "Current preview"
					: "Local bridge session",
			]);
			continue;
		}
		actions++;
		expiresAt = Math.min(expiresAt ?? claim.expiresAt, claim.expiresAt);
		rows.push([
			target.providerId,
			`Claim before ${new Date(claim.expiresAt).toUTCString()}`,
		]);
	}
	const providers = plan.provision.map(({ target }) => target.providerId);
	rows.push(["claim actions", String(actions)]);
	return {
		status: "active",
		summary: `${providers.join(" + ")} · ${actions} claim ${actions === 1 ? "action" : "actions"}`,
		lead:
			actions > 0
				? "The app preview runs in your browser. Claim each temporary station separately to keep it. Review any charges with its provider."
				: "Your local bridge controls how long the station stays available.",
		rows,
		expiresAt,
	} as const;
}
