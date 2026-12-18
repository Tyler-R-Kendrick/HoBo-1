/**
 * Preference only ever orders survivors.
 *
 * Compatibility is settled by the gates first; nothing in here can rescue an
 * incompatible recipe or let a cheaper provider buy its way past a refusal.
 */
import { describe, expect, it } from "vitest";
import {
	type CompareDestinationsInput,
	chooseRecipe,
	compareDestinations,
	compileRecipe,
	parseDeploymentRequest,
	parseSolutionRecipe,
	type SolutionRecipe,
	type VerifiedDestination,
} from "../src/index.js";
import { findStandardRecipe, fixtureYard } from "./catalog.js";
import {
	CATALOG,
	CHEAP_INCOMPATIBLE_CANDIDATE,
	capabilityFor,
	catalogDigestOf,
	compileInputFor,
	connectivity,
	EVIDENCE,
	evidenceFor,
	NOW,
	policyWith,
	registry,
	requestForRecipe,
	TRUST_REQUIREMENT,
	toCandidate,
	VERIFIER,
} from "./fixtures.js";

function requireRecipe(id: string): SolutionRecipe {
	const recipe = findStandardRecipe(id);
	if (recipe === undefined) throw new Error(`missing fixture recipe ${id}`);
	return recipe;
}

const neonSandbox = requireRecipe("recipe.neon.claimable-sql-sandbox/v1");
const prismaSandbox = requireRecipe("recipe.prisma.claimable-sql-sandbox/v1");
const netlifyReport = requireRecipe(
	"recipe.netlify.claimable-generated-report/v1",
);
const cloudflareReport = requireRecipe(
	"recipe.cloudflare.claimable-generated-report/v1",
);
const polyglot = requireRecipe(
	"recipe.cloudflare-neon-upstash.polyglot-saas/v1",
);

const DAY = 24 * 60 * 60 * 1000;

/** The same ask as the polyglot recipe, answered across two providers. */
const edge = fixtureYard("edge", "cloudflare", {
	api: "cloudflare.temporary-workers-api/v1",
	kv: "cloudflare.temporary-kv/v1",
});
const data = fixtureYard("data", "neon", {
	data: "neon.claimable-postgres/v1",
});
const twoProviderSaas = parseSolutionRecipe({
	schemaVersion: "hobo.solution-recipe/v1",
	id: "recipe.test.cloudflare-neon.sufficient-saas/v1",
	displayName: "Sufficient SaaS",
	description:
		"Two Yards where the polyglot recipe uses three. Semantically identical for this request.",
	yards: [
		{
			yard: edge,
			resourceOnly: false,
			sponsored: false,
			lease: {
				bootstrapClass: "anonymous-claimable",
				cleanupPolicy: "delete",
				renewable: false,
				claimByMsFromStart: DAY,
			},
		},
		{
			yard: data,
			resourceOnly: true,
			sponsored: false,
			lease: {
				bootstrapClass: "anonymous-claimable",
				cleanupPolicy: "retain-until-provider-expiry",
				renewable: false,
				claimByMsFromStart: DAY,
			},
		},
	],
	placements: [
		{
			placementId: "api",
			yard: edge,
			campId: "app",
			primitive: "api",
			capabilityRef: "api",
			satisfiesProfileId: "api.http/v1",
			runtimeModel: "serverless_faas",
			claim: {
				mode: "account-claim",
				atomicity: "single-resource",
				actionCount: 1,
				deadlineMsFromStart: DAY,
				creatorAuthorityAfterClaim: "rotatable",
			},
		},
		{
			placementId: "board",
			yard: edge,
			campId: "app",
			primitive: "kv",
			capabilityRef: "board",
			satisfiesProfileId: "kv.key-value/v1",
			claim: {
				mode: "none",
				atomicity: "single-resource",
				actionCount: 0,
				creatorAuthorityAfterClaim: "absent",
			},
		},
		{
			placementId: "db",
			yard: data,
			primitive: "data",
			capabilityRef: "db",
			satisfiesProfileId: "data.postgres/v1",
			claim: {
				mode: "resource-claim",
				atomicity: "single-resource",
				actionCount: 1,
				deadlineMsFromStart: DAY,
				creatorAuthorityAfterClaim: "rotatable",
			},
		},
	],
	edges: [
		{
			edgeId: "api-db",
			fromPlacementId: "api",
			toPlacementId: "db",
			primary: {
				connectivityImplementationId: "cloudflare.postgres.hyperdrive/v1",
				bindingProfileRef: "binding.postgresql/v1",
			},
		},
	],
	delivers: {
		claimCount: 2,
		claimKind: "provider-native",
		persistence: "persistent",
		realtime: "none",
		credentialCustody: "secret-ref",
		bootstrap: "public-anonymous",
	},
	bootstrap: {
		sponsoredCostCapMinorUnits: 0,
		sourceDisclosure: "public-source",
		requiredConsents: ["claim.deadline-understood"],
		offerTtlMs: 15 * 60 * 1000,
	},
});

const saasRequest = parseDeploymentRequest({
	deploymentRef: "junction/saas",
	capabilities: [
		capabilityFor("api", "api.http/v1", {
			runtime: { allowed: ["serverless_faas"] },
		}),
		capabilityFor("board", "kv.key-value/v1"),
		capabilityFor("db", "data.postgres/v1"),
	],
	dependencies: [
		{ fromCapabilityRef: "api", toCapabilityRef: "board" },
		{ fromCapabilityRef: "api", toCapabilityRef: "db" },
	],
	requestedSemantics: {
		claimCount: 3,
		claimKind: "provider-native",
		persistence: "persistent",
		realtime: "polling",
		credentialCustody: "secret-ref",
		bootstrap: "public-anonymous",
	},
});

const shared = {
	registry,
	catalog: CATALOG,
	catalogDigest: catalogDigestOf(CATALOG),
	connectivity,
	trustRequirement: TRUST_REQUIREMENT,
	evidence: EVIDENCE,
	verifier: VERIFIER,
	nowMs: NOW,
};

describe("chooseRecipe", () => {
	it("prefers the fewest provider boundaries that preserve the semantics", () => {
		const choice = chooseRecipe({
			...shared,
			request: saasRequest,
			policy: policyWith({ maximumProviderCount: 3, maximumClaimActions: 3 }),
			candidates: [polyglot, twoProviderSaas],
		});
		expect(choice.ranked).toHaveLength(2);
		expect(choice.winner?.recipe.id).toBe(
			"recipe.test.cloudflare-neon.sufficient-saas/v1",
		);
		// The advanced recipe is compatible — it simply costs more boundaries.
		expect(choice.ranked[1]?.recipe.id).toBe(polyglot.id);
	});

	it("does not let declaration order decide the winner", () => {
		const forward = chooseRecipe({
			...shared,
			request: saasRequest,
			policy: policyWith({ maximumProviderCount: 3, maximumClaimActions: 3 }),
			candidates: [polyglot, twoProviderSaas],
		});
		const reversed = chooseRecipe({
			...shared,
			request: saasRequest,
			policy: policyWith({ maximumProviderCount: 3, maximumClaimActions: 3 }),
			candidates: [twoProviderSaas, polyglot],
		});
		expect(reversed.winner?.recipe.id).toBe(forward.winner?.recipe.id);
		expect(reversed.ranked.map((entry) => entry.recipe.id)).toEqual(
			forward.ranked.map((entry) => entry.recipe.id),
		);
	});

	it("resolves one provider-neutral Postgres ask onto either product, deterministically", () => {
		const request = parseDeploymentRequest({
			deploymentRef: "junction/sandbox",
			capabilities: [capabilityFor("db", "data.postgres/v1")],
			requestedSemantics: neonSandbox.delivers,
		});
		const choice = chooseRecipe({
			...shared,
			request,
			policy: policyWith(),
			candidates: [prismaSandbox, neonSandbox],
		});
		expect(choice.ranked.map((entry) => entry.recipe.id)).toEqual([
			"recipe.neon.claimable-sql-sandbox/v1",
			"recipe.prisma.claimable-sql-sandbox/v1",
		]);
		expect(choice.outcomes.every((outcome) => outcome.compilation.ok)).toBe(
			true,
		);
	});

	it("resolves one provider-neutral static ask onto either host", () => {
		const request = parseDeploymentRequest({
			deploymentRef: "junction/report",
			capabilities: [
				// Provider-neutral means neutral about the runtime too: Cloudflare
				// serves the report from a Worker, Netlify from static hosting,
				// and the ask should not silently exclude one of them.
				capabilityFor("site", "web.static/v1", {
					runtime: { allowed: ["serverless_faas", "paas"] },
				}),
			],
			requestedSemantics: netlifyReport.delivers,
		});
		const choice = chooseRecipe({
			...shared,
			request,
			policy: policyWith(),
			candidates: [netlifyReport, cloudflareReport],
		});
		expect(choice.ranked).toHaveLength(2);
		expect(choice.winner?.recipe.id).toBe(
			"recipe.cloudflare.claimable-generated-report/v1",
		);
	});

	it("never lets a cheaper incompatible provider change the outcome", () => {
		const bargainYard = fixtureYard("data", "bargain", {
			data: "bargain.postgres/v1",
		});
		const bargainSandbox = parseSolutionRecipe({
			...neonSandbox,
			id: "recipe.test.bargain.claimable-sql-sandbox/v1",
			yards: neonSandbox.yards.map((yard) => ({
				...yard,
				yard: bargainYard,
			})),
			placements: neonSandbox.placements.map((placement) => ({
				...placement,
				yard: bargainYard,
			})),
		});
		const catalog = [...CATALOG, CHEAP_INCOMPATIBLE_CANDIDATE];
		const request = parseDeploymentRequest({
			deploymentRef: "junction/sandbox",
			capabilities: [capabilityFor("db", "data.postgres/v1")],
			requestedSemantics: neonSandbox.delivers,
		});

		const without = chooseRecipe({
			...shared,
			request,
			policy: policyWith(),
			candidates: [neonSandbox],
		});
		const with_ = chooseRecipe({
			...shared,
			request,
			catalog,
			catalogDigest: catalogDigestOf(catalog),
			policy: policyWith(),
			candidates: [neonSandbox, bargainSandbox],
		});

		expect(with_.winner?.recipe.id).toBe(
			"recipe.neon.claimable-sql-sandbox/v1",
		);
		expect(with_.winner?.compilation.resolutionDigest).toBe(
			without.winner?.compilation.resolutionDigest,
		);
		const bargain = with_.outcomes.find(
			(outcome) => outcome.recipeId === bargainSandbox.id,
		);
		expect(bargain?.compilation.ok).toBe(false);
		expect(
			bargain?.compilation.rejections.map((rejection) => rejection.code),
		).toContain("PROVIDER_MATURITY_DENIED");
	});

	it("reports every candidate's outcome, not only the survivors", () => {
		const choice = chooseRecipe({
			...shared,
			request: requestForRecipe(neonSandbox),
			policy: policyWith(),
			candidates: [neonSandbox, prismaSandbox],
		});
		expect(choice.outcomes.map((outcome) => outcome.recipeId)).toEqual([
			"recipe.neon.claimable-sql-sandbox/v1",
			"recipe.prisma.claimable-sql-sandbox/v1",
		]);
	});

	it("returns no winner when nothing is compatible", () => {
		const request = parseDeploymentRequest({
			deploymentRef: "junction/impossible",
			capabilities: [capabilityFor("db", "data.graph/v1")],
			requestedSemantics: neonSandbox.delivers,
		});
		const choice = chooseRecipe({
			...shared,
			request,
			policy: policyWith(),
			candidates: [neonSandbox, prismaSandbox],
		});
		expect(choice.winner).toBeUndefined();
		expect(choice.ranked).toEqual([]);
		expect(choice.outcomes).toHaveLength(2);
	});
});

function verifiedHost(
	recipe: SolutionRecipe,
	changes: Partial<VerifiedDestination> = {},
	request = requestForRecipe(recipe),
): VerifiedDestination {
	const input = compileInputFor(recipe, { request });
	const result = compileRecipe(input);
	if (!result.ok) throw new Error(JSON.stringify(result.rejections));
	return {
		kind: "managed-service",
		destinationId: "managed",
		revision: "report-v1",
		topologyDigest: result.topologyDigest,
		catalogDigest: input.catalogDigest,
		observedAtMs: NOW - DAY,
		expiresAtMs: NOW + DAY,
		jurisdictions: new Set(["DE"]),
		accounts: new Set(["primary"]),
		capabilities: new Set([
			"private-access",
			"durable-storage",
			"no-data-transfer",
		]),
		...changes,
	};
}

function destinationsFor(recipe: SolutionRecipe): CompareDestinationsInput {
	return {
		...compileInputFor(recipe),
		destinations: new Map([["managed", { kind: "managed-service", recipe }]]),
		verifiedLive: new Map([["managed", verifiedHost(recipe)]]),
		workload: { kind: "application", revision: "report-v1" },
		allowedJurisdictions: new Set(["DE"]),
		maximumAccounts: 1,
		privateAccess: true,
		allowDataTransfer: false,
	};
}

describe("compareDestinations", () => {
	it("keeps recent, app-specific evidence separate from compatibility and preview", () => {
		const input = destinationsFor(neonSandbox);
		const live = verifiedHost(neonSandbox);
		const receipts = new Map<string, Partial<VerifiedDestination>>([
			["z", {}],
			["a", {}],
			["other", { destinationId: "a" }],
			["future", { observedAtMs: NOW + 1 }],
			["expired", { expiresAtMs: NOW }],
			["old", { observedAtMs: NOW - 31 * DAY }],
			["moved", { topologyDigest: "different" }],
			["changed", { revision: "another-release" }],
			["swapped", { catalogDigest: "different" }],
		]);
		const targets: CompareDestinationsInput["destinations"] = new Map([
			["preview", { kind: "local-preview", recipe: neonSandbox }],
			...[...receipts.keys(), "untested"].map(
				(id) => [id, { kind: "managed-service", recipe: neonSandbox }] as const,
			),
		]);
		const choice = compareDestinations({
			...input,
			destinations: targets,
			verifiedLive: new Map(
				[...receipts].map(([id, change]) => [
					id,
					{ ...live, destinationId: id, ...change },
				]),
			),
		});
		expect(choice.recommendation?.id).toBe("a");
		expect(choice.ranked.map((row) => row.id)).toEqual(["a", "z"]);
		expect(
			choice.rejected.map((row) => [row.id, row.reasons[0]?.code]),
		).toEqual([
			["changed", "EVIDENCE_STALE"],
			["expired", "EVIDENCE_STALE"],
			["future", "EVIDENCE_STALE"],
			["moved", "EVIDENCE_STALE"],
			["old", "EVIDENCE_STALE"],
			["other", "EVIDENCE_STALE"],
			["preview", "PREVIEW_ONLY"],
			["swapped", "EVIDENCE_STALE"],
			["untested", "EVIDENCE_STALE"],
		]);
	});
	it("explains every missing guarantee and only recommends when all hold", () => {
		const input = destinationsFor(neonSandbox);
		const proof = verifiedHost(neonSandbox, {
			jurisdictions: new Set(["DE", "US"]),
			accounts: new Set(["a", "b"]),
			capabilities: new Set(),
		});
		const denied = compareDestinations({
			...input,
			verifiedLive: new Map([["managed", proof]]),
		});
		expect(
			denied.rejected.flatMap((row) =>
				row.reasons.map((reason) => reason.code),
			),
		).toEqual([
			"LOCATION_DENIED",
			"ACCOUNT_LIMIT",
			"PRIVATE_ACCESS_REQUIRED",
			"TRANSFER_DENIED",
			"PERSISTENCE_REQUIRED",
		]);
		expect(denied.recommendation).toBeNull();
		expect(denied.nextAction).toBeTruthy();
		expect(compareDestinations(input).recommendation?.id).toBe("managed");
	});
	it("refuses silent loss of polling even if everything else still matches", () => {
		const input = destinationsFor(neonSandbox);
		const request = parseDeploymentRequest({
			...input.request,
			requestedSemantics: {
				...input.request.requestedSemantics,
				realtime: "polling",
			},
		});
		expect(compareDestinations(input).recommendation?.id).toBe("managed");
		const changed = compareDestinations({ ...input, request });
		expect(changed.recommendation).toBeNull();
		expect(changed.rejected[0]?.reasons).toContainEqual(
			expect.objectContaining({
				code: "FEATURE_UNSATISFIED",
				action: expect.stringMatching(/updates/),
			}),
		);
	});
	it("orders verified destinations by recipe preference regardless of map insertion order", () => {
		const input = destinationsFor(neonSandbox);
		const sources = [
			["a", prismaSandbox],
			["z", neonSandbox],
		] as const;
		const live = new Map(
			sources.map(([destinationId, recipe]) => [
				destinationId,
				verifiedHost(recipe, { destinationId }, input.request),
			]),
		);
		for (const ordered of [sources, [...sources].reverse()]) {
			const options: CompareDestinationsInput["destinations"] = new Map(
				ordered.map(([id, recipe]) => [
					id,
					{ kind: "managed-service", recipe },
				]),
			);
			const choice = compareDestinations({
				...input,
				destinations: options,
				verifiedLive: live,
			});
			expect(choice.rejected).toEqual([]);
			expect(choice.ranked.map((row) => row.id)).toEqual(["z", "a"]);
		}
	});
	it("keeps provider limits and requested realtime semantics ahead of live readiness", () => {
		const input = destinationsFor(polyglot);
		expect(
			compareDestinations({
				...input,
				policy: policyWith({ maximumProviderCount: 1, maximumClaimActions: 3 }),
			}).rejected[0]?.reasons,
		).toContainEqual(
			expect.objectContaining({ code: "ARCHITECTURE_UNSUPPORTED" }),
		);
		const sql = destinationsFor(neonSandbox);
		const request = parseDeploymentRequest({
			...sql.request,
			requestedSemantics: {
				...sql.request.requestedSemantics,
				realtime: "websocket",
			},
		});
		expect(
			compareDestinations({ ...sql, request }).rejected[0]?.reasons,
		).toContainEqual(expect.objectContaining({ code: "WEBSOCKET_REQUIRED" }));
	});
});
it("checks the requested VM and host capabilities for any application", () => {
	const server = {
		definitionId: "fixture.private-server/v1",
		providerId: "fixture",
		profiles: ["api.http/v1"],
		runtimeModels: ["vm_iaas"],
		producesBindingProfiles: ["binding.http/v1"],
	} as const;
	const host = fixtureYard("server", server.providerId, {
		api: server.definitionId,
	});
	const recipe = parseSolutionRecipe({
		schemaVersion: "hobo.solution-recipe/v1",
		id: "recipe.test.private-server/v1",
		displayName: "Private server",
		description: "One private server.",
		yards: [
			{
				yard: host,
				resourceOnly: false,
				sponsored: false,
				lease: {
					bootstrapClass: "anonymous-claimable",
					cleanupPolicy: "delete",
					renewable: false,
					claimByMsFromStart: DAY,
				},
			},
		],
		placements: [
			{
				placementId: "app",
				yard: host,
				campId: "host",
				primitive: "api",
				capabilityRef: "app",
				satisfiesProfileId: "api.http/v1",
				runtimeModel: "vm_iaas",
				claim: {
					mode: "resource-claim",
					atomicity: "single-resource",
					actionCount: 1,
					deadlineMsFromStart: DAY,
					creatorAuthorityAfterClaim: "rotatable",
				},
			},
		],
		edges: [],
		delivers: {
			...neonSandbox.delivers,
			claimCount: 1,
			persistence: "persistent",
			realtime: "websocket",
		},
		bootstrap: { ...neonSandbox.bootstrap, sourceDisclosure: "public-source" },
	});
	const catalog = [toCandidate(server)];
	const options = compileInputFor(recipe, {
		catalog,
		catalogDigest: catalogDigestOf(catalog),
		evidence: [evidenceFor(server)],
	});
	const result = compileRecipe(options);
	if (!result.ok) throw new Error(JSON.stringify(result.rejections));
	const capabilities = new Set([
		"private-network",
		"durable-storage",
		"linux/amd64",
		"websocket",
		"private-access",
	]);
	const destinations: CompareDestinationsInput["destinations"] = new Map([
		["vm", { kind: "dedicated-vm", recipe }],
		["owner", { kind: "existing-host", recipe }],
		["worker", { kind: "edge", recipe }],
		["database", { kind: "managed-service", recipe }],
		["browser", { kind: "local-preview", recipe }],
	]);
	const input: CompareDestinationsInput = {
		...options,
		workload: {
			kind: "application",
			revision: "release-12",
			singleVm: true,
			requiredHostCapabilities: new Set(["linux/amd64", "private-network"]),
		},
		destinations,
		privateAccess: true,
		allowedJurisdictions: new Set(["DE"]),
		maximumAccounts: 1,
		allowDataTransfer: true,
		verifiedLive: new Map(
			[...destinations].map(([destinationId, { kind }]) => [
				destinationId,
				{
					destinationId,
					kind,
					revision: "release-12",
					topologyDigest: result.topologyDigest,
					catalogDigest: options.catalogDigest,
					observedAtMs: NOW,
					expiresAtMs: NOW + DAY,
					accounts: new Set(["owner"]),
					jurisdictions: new Set(["DE"]),
					capabilities,
				},
			]),
		),
	};
	const resultForHosts = compareDestinations(input);
	expect(resultForHosts.ranked.map((row) => row.id)).toEqual(["owner", "vm"]);
	expect(resultForHosts.rejected.map((row) => row.id)).toEqual([
		"browser",
		"database",
		"worker",
	]);
	const missing = compareDestinations({
		...input,
		workload: {
			...input.workload,
			requiredHostCapabilities: new Set(["snapshots", "linux/arm64"]),
		},
	});
	expect(missing.recommendation).toBeNull();
	expect(
		missing.rejected.find(({ id }) => id === "vm")?.reasons,
	).toContainEqual(
		expect.objectContaining({
			code: "FEATURE_UNSATISFIED",
			detail: "linux/arm64, snapshots",
		}),
	);
	const required = [...capabilities];
	for (let mask = 0; mask < 2 ** required.length; mask++) {
		const remaining = new Set(
			required.filter((_, bit) => (mask & (1 << bit)) !== 0),
		);
		const verifiedLive = new Map(
			[...input.verifiedLive].map(([id, proof]) => [
				id,
				{ ...proof, capabilities: remaining },
			]),
		);
		const choice = compareDestinations({ ...input, verifiedLive });
		expect(
			choice.ranked.map(({ id }) => id),
			JSON.stringify([...remaining]),
		).toEqual(remaining.size === required.length ? ["owner", "vm"] : []);
	}
});
