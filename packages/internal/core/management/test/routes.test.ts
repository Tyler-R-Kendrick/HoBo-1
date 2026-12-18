import { expect, it } from "vitest";
import { propagation } from "../src/operations/domain-evidence.js";
import {
	DomainChange,
	type DomainObservation,
	previewRoute,
	type RouteRule,
	routeChanges,
	routeTable,
} from "../src/operations/routes.js";
import { manualDomain } from "../src/operations.js";

const scope = { tenant: "a", environment: "prod" };
const root: RouteRule = {
	...scope,
	id: "r",
	host: "app.example.org",
	path: "/",
	service: "web",
	change: "release:1",
	visibility: "public",
	requestsPerMinute: 25,
};
const network = {
	privateNetwork: true,
	tunnel: false,
	verifiedHosts: new Set([root.host]),
};
const nested = { ...root, id: "api", path: "/api/", service: "backend" };
const run = (path: string, rules: RouteRule[]) =>
	previewRoute(scope, rules, network, `https://APP.example.org${path}`);

it("blocks ambiguous and private overrides even when a public root matches", () => {
	const routes = [root, nested];
	for (const path of ["/api", "/api/", "/api/v1?token=ignored"]) {
		expect(run(path, routes)).toMatchObject({
			status: "matched",
			route: { id: "api", requestsPerMinute: 25 },
		});
		expect(
			run(path, [root, { ...nested, visibility: "private" }]),
		).toMatchObject({ reason: "private-only" });
		expect(
			run(path, [...routes, { ...nested, id: "shadow", path: "/api" }]),
		).toMatchObject({ reason: "ambiguous" });
	}
	expect(run("/apix", routes)).toMatchObject({ route: { id: "r" } });
	expect(run("/", [root, { ...nested, environment: "dev" }])).toMatchObject({
		reason: "hostname-in-use",
	});
	expect(
		routeTable(scope, routes, { ...network, verifiedHosts: new Set() }).every(
			(row) => row.block === "verify-domain",
		),
	).toBe(true);
	expect(
		routeTable(scope, [{ ...root, visibility: "private" }], {
			...network,
			privateNetwork: false,
		})[0]?.block,
	).toBe("private-network-required");
	expect(() => run("/api/%2e%2e", routes)).toThrow();
	expect(routeChanges(scope, [root], routes, network)).toMatchObject([
		{ id: "api", changeLink: "/projects/changes/release%3A1" },
	]);
	expect(routeChanges(scope, routes, [nested, root], network)).toEqual([]);
});

const old = { target: "blue.example.org", ttlSeconds: 300 };
const intent = {
	...scope,
	host: root.host,
	fallback: old.target,
	desired: { target: "green.example.org", ttlSeconds: 60 },
	routeRevision: "release-2",
	challengeExpiresMs: 100,
	proof: "claim-1",
};
const initial: DomainObservation = {
	ownership: "owned",
	record: old,
	revision: "r1",
	challengeMatched: true,
	certificate: "pending",
	httpsHealthy: false,
	routeRevision: "release-2",
};

it("refuses stale records, expiry, ownership changes and failed renewal without a write", async () => {
	let current = initial;
	let now = 1;
	const changes = new DomainChange(
		{
			observe: async () => current,
			authorize: async () => true,
			replaceOwned: async () => {
				throw new Error("unexpected record replacement");
			},
			switchVerified: async () => {
				throw new Error("unexpected traffic switch");
			},
		},
		() => now,
	);
	const { digest } = await changes.review(intent);
	for (const changed of [
		{ revision: "r2" },
		{ record: { ...old, ttlSeconds: 75 } },
		{ ownership: "foreign" },
		{ certificate: "renewal-failed" },
		{ routeRevision: "new" },
		{ challengeMatched: false },
	] as const) {
		current = { ...initial, ...changed };
		await expect(changes.apply(intent, digest)).rejects.toThrow(
			/changed|occupied|Renew|validation/,
		);
	}
	current = initial;
	now = 100;
	await expect(changes.apply(intent, digest)).rejects.toThrow(/Expired/);
});

it("rechecks propagation and HTTPS, carries the exact rollback and never overwrites after review", async () => {
	let state = initial,
		writes = 0,
		switches = 0;
	const changes = new DomainChange(
		{
			observe: async () => state,
			authorize: async () => true,
			replaceOwned: async (plan) => {
				expect(plan.before).toEqual(old);
				state = { ...state, record: plan.after, revision: "r2" };
				writes++;
				return state;
			},
			switchVerified: async (plan, evidence) => {
				expect(evidence.httpsHealthy).toBe(true);
				expect(plan.intent.routeRevision).toBe(evidence.routeRevision);
				switches++;
			},
		},
		() => 1,
	);
	const first = await changes.review(intent);
	expect(await changes.apply(intent, first.digest)).toMatchObject({
		status: "held",
		rollback: { restore: old },
	});
	expect(switches).toBe(0);
	await expect(changes.apply(intent, first.digest)).rejects.toThrow(/changed/);
	state = { ...state, httpsHealthy: true, certificate: "valid" };
	expect(
		(await changes.apply(intent, (await changes.review(intent)).digest)).status,
	).toBe("active");
	expect({ writes, switches }).toEqual({ writes: 1, switches: 1 });
});

it("matches a split TXT and canonical target while refusing ambiguous or unobserved DNS", async () => {
	const resolver = {
		resolveTxt: async (name: string) =>
			name === `_hobo.${intent.host}` ? [["claim", "-1"]] : [],
		resolveCname: async (name: string) =>
			name === intent.host ? [`${intent.desired.target.toUpperCase()}.`] : [],
	};
	expect(await propagation(intent, resolver)).toEqual({
		propagated: true,
		challengeMatched: true,
		observed: true,
	});
	expect(
		(
			await propagation(intent, {
				...resolver,
				resolveCname: async () => [intent.desired.target, "other.example.org"],
			})
		).propagated,
	).toBe(false);
	expect(
		await propagation(intent, {
			...resolver,
			resolveTxt: async () => {
				throw new Error("not available");
			},
		}),
	).toMatchObject({ observed: false, challengeMatched: false });
});

it("agrees with independent authorization and publication predicates over the complete boolean domain", async () => {
	let success = 0;
	for (let mask = 0; mask < 256; mask++) {
		const yes = (bit: number) => !!(mask & (1 << bit));
		const snapshot: DomainObservation = {
			...initial,
			ownership: yes(0) ? "owned" : "foreign",
			record: intent.desired,
			challengeMatched: yes(1),
			certificate: yes(2) ? "valid" : "pending",
			httpsHealthy: yes(3),
			routeRevision: yes(4) ? intent.routeRevision : "other",
		};
		let active = false;
		let reads = 0;
		const action = new DomainChange(
			{
				observe: async () => {
					reads++;
					return reads === 3 && !yes(7)
						? { ...snapshot, revision: "r3" }
						: snapshot;
				},
				authorize: async () => yes(5),
				replaceOwned: async () => {
					throw new Error("Unexpected change");
				},
				switchVerified: async () => {
					active = true;
				},
			},
			() => (yes(6) ? 1 : 100),
		);
		const { digest } = await action.review(intent);
		const result = await action.apply(intent, digest).catch(() => undefined);
		if (active) success++;
		expect([active, result?.status === "active"]).toEqual([
			mask === 255,
			mask === 255,
		]);
	}
	expect(success).toBe(1);
});

it("never interprets truncated or unrelated provider inventory as authorization", async () => {
	let count = 0;
	const reader = manualDomain({
		tenant: scope.tenant,
		environment: scope.environment,
		hostname: root.host,
		gatewayHostname: intent.desired.target,
		zone: "example.org",
		provider: {
			list: async () => {
				count++;
				return count === 1
					? []
					: [
							{
								name: root.host,
								type: "A",
								content: "192.0.2.3",
								ttl: 60,
								gatewayTarget: false,
							},
						];
			},
		},
		endpoint: {
			address: "127.0.0.1",
			port: 443,
			expectedSha256: "0".repeat(64),
		},
		inventory: async () => initial,
		authorize: async () => true,
		switchVerified: async () => {
			throw new Error("unverified");
		},
	});
	await expect(reader.review({ ...intent, tenant: "other" })).rejects.toThrow(
		/scope/,
	);
	await expect(
		reader.review({
			...intent,
			desired: { ...intent.desired, target: "different.example.org" },
		}),
	).rejects.toThrow(/gateway/);
	expect(count).toBe(0);
	for (let index = 0; index < 2; index++) {
		const plan = await reader.review(intent);
		expect(plan.reason).toMatch(/occupied/);
		expect(plan.manual).toBeUndefined();
	}
	expect(count).toBe(2);
});

it("only suggests a manual write for a safe, current and necessary CNAME delta", async () => {
	const states = ["owned", "vacant", "foreign"] as const;
	const certificates = ["valid", "pending", "renewal-failed"] as const;
	const records = [
		null,
		old,
		{ ...old, ttlSeconds: intent.desired.ttlSeconds },
		{ ...intent.desired, ttlSeconds: 120 },
		{ ...intent.desired, target: "GREEN.Example.ORG." },
	];
	let suggested = 0;
	for (const ownership of states)
		for (const certificate of certificates)
			for (const record of records)
				for (let mask = 0; mask < 8; mask++) {
					const current = {
						...initial,
						record,
						ownership,
						certificate,
						challengeMatched: (mask & 1) !== 0,
						routeRevision: mask & 2 ? intent.routeRevision : "replaced",
					};
					const refuse = async () => {
						throw new Error("Review must be read-only");
					};
					const controller = new DomainChange(
						{
							observe: async () => current,
							authorize: refuse,
							replaceOwned: refuse,
							switchVerified: refuse,
						},
						() => (mask & 4 ? 99 : 100),
					);
					const plan = await controller.review(intent);
					const valid = record ? ownership === "owned" : ownership === "vacant";
					const changed =
						record?.target === old.target ||
						record?.ttlSeconds !== intent.desired.ttlSeconds;
					const allowed =
						valid && changed && mask === 7 && certificate !== "renewal-failed";
					expect(plan.manual !== undefined).toBe(allowed);
					if (allowed) {
						suggested++;
						expect(plan.manual).toContain("owner approval");
						expect(plan.manual).toContain(intent.host);
						expect(plan.manual).toContain(intent.desired.target);
						expect(plan.manual).toContain("60 seconds");
					} else {
						expect(JSON.stringify(plan)).not.toContain("Set only");
					}
				}
	expect(suggested).toBe(8);
});

it("requires explicit host and private network capability grants", () => {
	const untrusted = {
		...network,
		verifiedHosts: new Set(network.verifiedHosts),
	};
	Object.assign(untrusted, { privateNetwork: "false", tunnel: 1 });
	Object.assign(untrusted.verifiedHosts, { has: () => "false" });
	const [publicRoute] = routeTable(scope, [root], untrusted);
	expect(publicRoute).toMatchObject({
		block: "verify-domain",
		alternatives: [],
	});
	expect(
		routeTable(scope, [{ ...root, visibility: "private" }], untrusted)[0]
			?.block,
	).toBe("private-network-required");
});

it("requires a live exact grant before writing and again after readback", async () => {
	const active: DomainObservation = {
		...initial,
		revision: "r2",
		record: intent.desired,
		certificate: "valid",
		httpsHealthy: true,
	};
	for (const step of [1, 2, 3]) {
		for (const outcome of [
			false,
			"false",
			{ approved: false },
			1,
			"expired",
			true,
		]) {
			let approvals = 0,
				writes = 0,
				switches = 0,
				now = 1;
			const policy = { authorize: async () => true };
			Object.assign(policy, {
				authorize: async () => {
					if (++approvals !== step) return true;
					if (outcome !== "expired") return outcome;
					now = intent.challengeExpiresMs;
					return true;
				},
			});
			const controller = new DomainChange(
				{
					...policy,
					observe: async () => (writes ? active : initial),
					replaceOwned: async () => {
						writes++;
						return active;
					},
					switchVerified: async () => {
						switches++;
					},
				},
				() => now,
			);
			const plan = await controller.review(intent);
			const result = controller.apply(intent, plan.digest);
			if (outcome === true) expect((await result).status).toBe("active");
			else if (step < 3)
				await expect(result).rejects.toThrow(/unauthorized|expired|changed/);
			else
				expect(await result).toMatchObject({
					status: "held",
					rollback: plan.rollback,
				});
			expect(writes).toBe(outcome === true || step === 3 ? 1 : 0);
			expect(switches).toBe(outcome === true ? 1 : 0);
		}
	}
});

it("withholds publication on receipt drift and retains rollback when rechecking fails", async () => {
	const healthy: DomainObservation = {
		...initial,
		revision: "r2",
		record: intent.desired,
		certificate: "valid",
		httpsHealthy: true,
	};
	for (const fault of [
		"challenge",
		"route",
		"dns",
		"invalid",
		"read",
		"grant",
	]) {
		let written = false,
			switches = 0;
		const controller = new DomainChange(
			{
				observe: async () => {
					if (!written) return initial;
					if (fault === "read") throw new Error("Read unavailable");
					return healthy;
				},
				authorize: async () => {
					if (written && fault === "grant")
						throw new Error("Decision unavailable");
					return true;
				},
				replaceOwned: async () => {
					written = true;
					return {
						...healthy,
						record:
							fault === "invalid"
								? { ...intent.desired, ttlSeconds: -1 }
								: intent.desired,
						challengeMatched: fault !== "challenge",
						routeRevision:
							fault === "route" ? "changed" : healthy.routeRevision,
						revision: fault === "dns" ? "changed" : healthy.revision,
					};
				},
				switchVerified: async () => {
					switches++;
				},
			},
			() => 1,
		);
		const review = await controller.review(intent);
		expect(await controller.apply(intent, review.digest)).toMatchObject({
			status: "held",
			rollback: review.rollback,
			fallback: intent.fallback,
		});
		expect({ written, switches }).toEqual({ written: true, switches: 0 });
	}
});
