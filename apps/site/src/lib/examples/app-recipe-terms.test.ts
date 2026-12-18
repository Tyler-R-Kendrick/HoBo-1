import { describe, expect, it } from "vitest";

import {
	compareByTerms,
	primitivesForExample,
	recipesForExample,
	stationClaim,
	termsForDeployment,
	termsRows,
} from "./app-recipe-terms.js";
import {
	mergeBudgetPolicy,
	resolveDeployPlan,
	type StationTarget,
} from "./policy-planner.js";
import type { RecipeTerm } from "./recipe-terms.js";
import type { DeployedStation } from "./station-registry.js";

function exampleWith(
	resources: Readonly<Record<string, "kv" | "queue">>,
	routeCount: number,
) {
	const example = {
		id: "app",
		title: "App",
		runtime: {
			schemaVersion: "hobo.try-runtime/v1",
			resources: Object.fromEntries(
				Object.entries(resources).map(([name, kind]) => [
					name,
					{ kind, initial: null },
				]),
			),
			routes: Array.from({ length: routeCount }, () => ({
				method: "GET",
				path: "/",
				action: "health",
			})),
		},
	};
	return example as never;
}

function termWith(overrides: Partial<RecipeTerm>): RecipeTerm {
	return {
		recipeId: "recipe.test/v1",
		displayName: "Test",
		description: "",
		providerIds: ["test"],
		primitives: ["api"],
		claimActionCount: 1,
		earliestClaimDeadlineMs: 60 * 60 * 1000,
		claimKind: "provider-native",
		persistence: "ephemeral",
		realtime: "none",
		credentialCustody: "secret-ref",
		bootstrapFunding: "public-anonymous",
		bootstrapClasses: ["anonymous-claimable"],
		cleanupPolicies: ["delete"],
		sponsoredCostCapMinorUnits: 0,
		sourceDisclosure: "public-source",
		requiredConsents: ["claim.ownership-transfer"],
		offerTtlMs: 900_000,
		placements: [],
		...overrides,
	};
}

describe("what an app needs", () => {
	it("reads the primitives off the app's own resources and routes", () => {
		expect(primitivesForExample(exampleWith({ log: "kv" }, 3))).toEqual([
			"api",
			"kv",
		]);
	});

	it("does not claim an api for an app that serves no route", () => {
		expect(primitivesForExample(exampleWith({ log: "kv" }, 0))).toEqual(["kv"]);
	});
});

describe("matching an app to terms", () => {
	it("only offers recipes that place everything the app declares", () => {
		const matches = recipesForExample(exampleWith({ log: "kv" }, 2));
		expect(matches.length).toBeGreaterThan(0);
		for (const term of matches) {
			expect(term.primitives).toContain("kv");
			expect(term.primitives).toContain("api");
		}
	});

	it("offers nothing for an app that declares nothing", () => {
		expect(recipesForExample(exampleWith({}, 0))).toEqual([]);
	});
});

describe("ranking terms for the visitor", () => {
	it("prefers fewer ownership ceremonies", () => {
		const fewer = termWith({ recipeId: "a/v1", claimActionCount: 1 });
		const more = termWith({ recipeId: "b/v1", claimActionCount: 3 });
		expect([more, fewer].sort(compareByTerms)[0]).toBe(fewer);
	});

	it("prefers more time to complete them", () => {
		const longer = termWith({
			recipeId: "a/v1",
			earliestClaimDeadlineMs: 24 * 60 * 60 * 1000,
		});
		const shorter = termWith({
			recipeId: "b/v1",
			earliestClaimDeadlineMs: 60 * 60 * 1000,
		});
		expect([shorter, longer].sort(compareByTerms)[0]).toBe(longer);
	});

	it("prefers a deployment that owes nobody anything", () => {
		const free = termWith({ recipeId: "a/v1" });
		const sponsored = termWith({
			recipeId: "b/v1",
			bootstrapFunding: "sponsored",
			sponsoredCostCapMinorUnits: 500,
		});
		expect([sponsored, free].sort(compareByTerms)[0]).toBe(free);
	});
});

describe("the disclosure rows", () => {
	it("say plainly when nothing changes hands", () => {
		const rows = new Map(
			termsRows(
				termWith({
					claimActionCount: 0,
					earliestClaimDeadlineMs: null,
					requiredConsents: [],
				}),
			),
		);
		expect(rows.get("claim actions")).toMatch(/nothing leaves this machine/u);
		expect(rows.get("you consent to")).toMatch(/no ownership changes hands/u);
		expect(rows.get("claim deadline")).toBe("no deadline");
	});

	it("name the cap when HoBo is paying", () => {
		const rows = new Map(
			termsRows(
				termWith({
					bootstrapFunding: "sponsored",
					sponsoredCostCapMinorUnits: 500,
				}),
			),
		);
		expect(rows.get("paid by")).toBe("HoBo, capped at 500 minor units");
	});
});

describe("the terms of the selected stations", () => {
	const now = Date.parse("2026-08-06T00:00:00Z");
	const policy = mergeBudgetPolicy({ redundancy: "mirror" });
	function station(targetId: string, ttl?: number): DeployedStation {
		const base = {
			id: `station:${targetId}`,
			yardId: `yard:${targetId}`,
			providerId: targetId,
			targetId,
			createdAt: new Date(now).toISOString(),
			label: targetId,
			policy,
		};
		if (ttl === undefined) return base;
		return {
			...base,
			claimUrl: `https://${targetId}.example/claim`,
			expiresAt: new Date(now + ttl).toISOString(),
		};
	}
	const local = station("browser-wasm");
	const first = station("netlify", 3_600_000);
	const second = station("cloudflare", 7_200_000);
	const pool = [local, first, second];
	const yards = pool.map(({ yardId, providerId, targetId }) => ({
		id: yardId,
		providerId,
		targetId,
		campId: "camp",
	}));
	function terms(
		selection: readonly DeployedStation[],
		time = now,
		registry = pool,
	) {
		const targets: StationTarget[] = selection.map(
			({ targetId, yardId, providerId }) => ({
				id: targetId,
				yardId,
				providerId,
				canHostNow: true,
				resourceClass:
					targetId === "browser-wasm" ? "local" : "anonymous-remote",
				estimatedMonthlySpendUsd: 0,
			}),
		);
		return termsForDeployment(
			yards,
			resolveDeployPlan(targets, policy),
			registry,
			time,
		);
	}

	it("discloses only selected claims and clears them on a switch to the browser", () => {
		const remote = terms([first, second]);
		expect(remote.status).toBe("active");
		expect(remote.expiresAt).toBe(now + 3_600_000);
		expect(new Map(remote.rows).get("claim actions")).toBe("2");
		expect(remote.summary).toContain("netlify");
		expect(remote.summary).toContain("cloudflare");
		expect(JSON.stringify(remote.rows)).not.toContain("https://");
		const browser = terms([local], now, [
			{
				...first,
				targetId: local.targetId,
				providerId: local.providerId,
				yardId: local.yardId,
			},
		]);
		expect(browser.status).toBe("active");
		expect(new Map(browser.rows).get("claim actions")).toBe("0");
		expect(browser.summary).toContain("no sponsor");
		expect(browser.expiresAt).toBeNull();
		expect(JSON.stringify(browser)).not.toMatch(
			/netlify|cloudflare|deadline|https:/iu,
		);
	});

	it.each(["webernetes", "lakebed"])(
		"matches %s bridge endpoints only to their own station",
		(target) => {
			const host = station(target);
			const endpointUrl = `http://127.0.0.1:8787/stations/${encodeURIComponent(host.id)}`;
			expect(stationClaim({ ...host, endpointUrl }, now)).toBeNull();
			expect(
				stationClaim({ ...host, endpointUrl: `${endpointUrl}other` }, now),
			).toBe("unavailable");
			expect(
				stationClaim(
					{
						...host,
						endpointUrl: endpointUrl.replace("127.0.0.1", "other.example"),
					},
					now,
				),
			).toBe("unavailable");
		},
	);

	it("rejects stale, missing and mismatched hosts without reusing earlier terms", () => {
		expect(terms([first, second], now + 3_600_000).status).toBe("expired");
		expect(terms([second], now + 3_600_000).status).toBe("active");
		for (const records of [
			[],
			[{ ...first, providerId: "cloudflare" }],
			[{ ...first, expiresAt: "invalid" }],
			[{ ...first, claimUrl: "javascript:alert(1)" }],
			[station("netlify")],
		]) {
			const result = terms([first], now, records);
			expect(result.status).toBe("unavailable");
			expect(result.rows).toEqual([]);
		}
		expect(
			terms([{ ...first, providerId: "cloudflare" }], now, [
				{ ...first, providerId: "cloudflare" },
			]).status,
		).toBe("unavailable");
	});
});
