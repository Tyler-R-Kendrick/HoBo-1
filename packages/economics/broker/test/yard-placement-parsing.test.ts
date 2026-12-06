import { describe, expect, test } from "vitest";

import {
	createYardGenerationSaga,
	DEFAULT_YARD_GENERATION_POLICY,
	planYardGeneration,
	type YardGenerationConnector,
} from "../src/yard-placement/generation.js";
import {
	createYardInventory,
	createYardRuntimeCatalog,
	localYardInstance,
} from "../src/yard-placement/inventory.js";
import * as yardPlacementTypes from "../src/yard-placement/types.js";

const contentHashOf = yardPlacementTypes.contentHashOf;
const emptyYardPlacement = yardPlacementTypes.emptyYardLayout;
const parseCampPlacement = yardPlacementTypes.parseCampLayout;
const parseYardPlacement = yardPlacementTypes.parseYardLayout;
type YardPlacement = ReturnType<typeof parseYardPlacement>;
type YardGenerationPlan = yardPlacementTypes.YardGenerationPlan;
type YardGenerationPolicy = yardPlacementTypes.YardGenerationPolicy;
type YardRuntimeRegistration = yardPlacementTypes.YardRuntimeRegistration;

describe("parseYardShape", () => {
	test("absent input yields the empty shape rather than throwing", () => {
		expect(parseYardPlacement(undefined)).toEqual(emptyYardPlacement());
		expect(parseYardPlacement(null)).toEqual(emptyYardPlacement());
	});

	test("a non-object is refused", () => {
		for (const bad of ["shape", 42, true]) {
			expect(() => parseYardPlacement(bad)).toThrow(TypeError);
		}
	});

	test("an array is refused even though it is technically an object", () => {
		expect(() => parseYardPlacement([])).toThrow(TypeError);
		expect(() => parseYardPlacement([{ regions: ["a"] }])).toThrow(TypeError);
	});

	test("an empty object parses to the empty shape", () => {
		expect(parseYardPlacement({})).toEqual(emptyYardPlacement());
	});

	test("providerId and runtimeId are omitted when blank, not set to an empty string", () => {
		const parsed = parseYardPlacement({ providerId: "", runtimeId: "" });
		expect("providerId" in parsed).toBe(false);
		expect("runtimeId" in parsed).toBe(false);
	});

	test("a non-string providerId is dropped rather than coerced", () => {
		expect("providerId" in parseYardPlacement({ providerId: 42 })).toBe(false);
		expect("providerId" in parseYardPlacement({ providerId: null })).toBe(
			false,
		);
		expect("providerId" in parseYardPlacement({ providerId: ["aws"] })).toBe(
			false,
		);
	});

	test("a real providerId and runtimeId are preserved", () => {
		const parsed = parseYardPlacement({ providerId: "aws", runtimeId: "rt-1" });
		expect(parsed.providerId).toBe("aws");
		expect(parsed.runtimeId).toBe("rt-1");
	});

	test("list fields are sorted and deduplicated", () => {
		const parsed = parseYardPlacement({
			regions: ["us-west", "eu-west", "us-west", "ap-south"],
		});
		expect(parsed.regions).toEqual(["ap-south", "eu-west", "us-west"]);
	});

	test("non-string and empty list entries are dropped", () => {
		const parsed = parseYardPlacement({
			require: ["gpu", "", 42, null, "gpu", { a: 1 }],
		});
		expect(parsed.require).toEqual(["gpu"]);
	});

	test("a non-array list field falls back to the empty default", () => {
		const parsed = parseYardPlacement({
			regions: "us-west",
			require: { a: 1 },
		});
		expect(parsed.regions).toEqual([]);
		expect(parsed.require).toEqual([]);
	});

	test("every list field is normalised, not just the common ones", () => {
		const messy = ["b", "a", "b"];
		const parsed = parseYardPlacement({
			regions: messy,
			require: messy,
			prefer: messy,
			residency: messy,
			isolation: messy,
			network: messy,
			componentHosts: messy,
		});
		for (const field of [
			parsed.regions,
			parsed.require,
			parsed.prefer,
			parsed.residency,
			parsed.isolation,
			parsed.network,
			parsed.componentHosts,
		]) {
			expect(field).toEqual(["a", "b"]);
		}
	});

	test("labels keep only string values and are key-sorted", () => {
		const parsed = parseYardPlacement({
			labels: { z: "last", a: "first", bad: 42, alsoBad: null },
		});
		expect(Object.keys(parsed.labels)).toEqual(["a", "z"]);
		expect(parsed.labels).toEqual({ a: "first", z: "last" });
	});

	test("a non-object labels field yields an empty map", () => {
		expect(parseYardPlacement({ labels: "nope" }).labels).toEqual({});
		expect(parseYardPlacement({ labels: ["a"] }).labels).toEqual({});
		expect(parseYardPlacement({ labels: null }).labels).toEqual({});
	});

	test("properties accept nested JSON and are recursively key-sorted", () => {
		const parsed = parseYardPlacement({
			properties: { z: 1, a: { nested: true, deep: [1, "two", null] } },
		});
		expect(Object.keys(parsed.properties)).toEqual(["a", "z"]);

		expect(Object.keys(parsed.properties.a as object)).toEqual([
			"deep",
			"nested",
		]);
	});

	test("properties preserve every JSON scalar type", () => {
		const parsed = parseYardPlacement({
			properties: { n: 42, b: false, s: "text", nil: null },
		});
		expect(parsed.properties).toEqual({
			n: 42,
			b: false,
			s: "text",
			nil: null,
		});
	});

	test("a property that is not JSON-safe is rejected", () => {
		expect(() => parseYardPlacement({ properties: { fn: () => 1 } })).toThrow(
			TypeError,
		);
		expect(() =>
			parseYardPlacement({ properties: { sym: Symbol("x") } }),
		).toThrow(TypeError);
	});

	test("a non-array camps field yields no camps", () => {
		expect(parseYardPlacement({ camps: "not-an-array" }).camps).toEqual([]);
	});

	test("camps are parsed element-wise", () => {
		const parsed = parseYardPlacement({
			camps: [{ id: "c1", require: ["gpu"] }, { id: "c2" }],
		});
		expect(parsed.camps).toHaveLength(2);
		expect(parsed.camps[0]?.id).toBe("c1");
		expect(parsed.camps[0]?.require).toEqual(["gpu"]);
	});

	test("the parsed shape is frozen", () => {
		expect(Object.isFrozen(parseYardPlacement({ regions: ["a"] }))).toBe(true);
	});
});

describe("parseCampShape", () => {
	test("a non-object yields an empty camp rather than throwing", () => {
		for (const bad of [null, "camp", 42, [], undefined]) {
			const parsed = parseCampPlacement(bad);
			expect(parsed.require).toEqual([]);
			expect(parsed.labels).toEqual({});
		}
	});

	test("optional identity fields are omitted when not strings", () => {
		const parsed = parseCampPlacement({ id: 42, env: null, envType: ["x"] });
		expect("id" in parsed).toBe(false);
		expect("env" in parsed).toBe(false);
		expect("envType" in parsed).toBe(false);
	});

	test("an empty-string id is preserved, unlike on the yard shape", () => {
		expect(parseCampPlacement({ id: "" }).id).toBe("");
	});

	test("lists are normalised the same way as on the yard shape", () => {
		const parsed = parseCampPlacement({
			require: ["b", "a", "b", "", 7],
			runtimeRequirements: ["wasm", "wasm"],
		});
		expect(parsed.require).toEqual(["a", "b"]);
		expect(parsed.runtimeRequirements).toEqual(["wasm"]);
	});

	test("the parsed camp is frozen", () => {
		expect(Object.isFrozen(parseCampPlacement({ id: "c1" }))).toBe(true);
	});
});

describe("contentHashOf", () => {
	test("key order does not change the hash", () => {
		expect(contentHashOf({ a: 1, b: 2 })).toBe(contentHashOf({ b: 2, a: 1 }));
	});

	test("nested key order does not change the hash either", () => {
		expect(contentHashOf({ outer: { a: 1, b: 2 } })).toBe(
			contentHashOf({ outer: { b: 2, a: 1 } }),
		);
	});

	test("array order does change the hash", () => {
		expect(contentHashOf([1, 2])).not.toBe(contentHashOf([2, 1]));
	});

	test("different values hash differently", () => {
		expect(contentHashOf({ a: 1 })).not.toBe(contentHashOf({ a: 2 }));
	});

	test("it handles primitives and null", () => {
		expect(contentHashOf(null)).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(contentHashOf("text")).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(contentHashOf(42)).not.toBe(contentHashOf("42"));
	});

	test("two shapes that mean the same thing hash the same", () => {
		const a = parseYardPlacement({
			regions: ["us-west", "eu-west"],
			labels: { z: "1", a: "2" },
		});
		const b = parseYardPlacement({
			labels: { a: "2", z: "1" },
			regions: ["eu-west", "us-west", "eu-west"],
		});
		expect(contentHashOf(a)).toBe(contentHashOf(b));
	});
});

describe("the yard inventory read model", () => {
	const registration = (yardId: string) =>
		localYardInstance({ yardId, ownerTenantId: "t1", providerId: "local" });

	test("applies registrations, sequences, status changes, capacity updates, and ignores ghosts", () => {
		const inv = createYardInventory("broker-1");
		inv.apply({
			type: "yard.Registered",
			yard: { ...registration("yard:a"), registrationSeq: 0 },
		});
		expect(inv.get("yard:a")?.registrationSeq).toBe(1);
		inv.apply({
			type: "yard.Registered",
			yard: { ...registration("yard:b"), registrationSeq: 99 },
		});
		expect(inv.get("yard:b")?.registrationSeq).toBe(99);
		inv.apply({
			type: "yard.StatusChanged",
			yardId: "yard:ghost",
			status: "draining",
			observedAt: "2026-01-01T00:00:00.000Z",
		});
		inv.apply({
			type: "yard.CapacityUpdated",
			yardId: "yard:ghost",
			capacity: { classes: { default: 1 }, reservations: {} },
		});
		expect(inv.get("yard:ghost")).toBeUndefined();
		expect(inv.snapshot().seq).toBe(4);
		const before = inv.get("yard:a")?.health.generation ?? 0;
		inv.apply({
			type: "yard.StatusChanged",
			yardId: "yard:a",
			status: "draining",
			observedAt: "2026-02-02T00:00:00.000Z",
		});
		expect(inv.get("yard:a")).toMatchObject({
			status: "draining",
			health: {
				generation: before + 1,
				observedAt: "2026-02-02T00:00:00.000Z",
			},
		});
		inv.apply({
			type: "yard.CapacityUpdated",
			yardId: "yard:b",
			capacity: { classes: { gpu: 4 }, reservations: { held: 1 } },
		});
		expect(inv.get("yard:b")).toMatchObject({
			status: "ready",
			capacity: { classes: { gpu: 4 } },
		});
		inv.apply({
			type: "yard.Registered",
			yard: { ...registration("yard:a"), ownerTenantId: "t2" },
		});
		expect(inv.snapshot().yards).toHaveLength(2);
		expect(inv.get("yard:a")?.ownerTenantId).toBe("t2");
	});

	test("snapshot ordering is canonical, frozen, and hashable when empty", () => {
		const emptySnap = createYardInventory("broker-1").snapshot();
		expect(emptySnap.yards).toHaveLength(0);
		expect(emptySnap.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
		const forward = createYardInventory("broker-1");
		const reverse = createYardInventory("broker-1");
		for (const id of ["yard:c", "yard:a", "yard:b"])
			forward.apply({ type: "yard.Registered", yard: registration(id) });
		for (const id of ["yard:a", "yard:b", "yard:c"])
			reverse.apply({ type: "yard.Registered", yard: registration(id) });
		const snap = forward.snapshot();
		expect(snap.yards.map((y) => y.yardId)).toEqual([
			"yard:a",
			"yard:b",
			"yard:c",
		]);
		expect(snap.yards.map((y) => y.yardId)).toEqual(
			reverse.snapshot().yards.map((y) => y.yardId),
		);
		expect([Object.isFrozen(snap), Object.isFrozen(snap.yards)]).toEqual([
			true,
			true,
		]);
	});
});

describe("the runtime catalog", () => {
	function runtime(
		overrides: Partial<YardRuntimeRegistration> & { runtimeId: string },
	): YardRuntimeRegistration {
		return {
			schemaVersion: "hobo.yard-runtime/v1",
			providerId: "aws",
			version: "1.0.0",
			status: "approved",
			priority: 0,
			default: false,
			generatorConnectorId: "conn-1",
			requiredPermissions: [],
			...overrides,
		} as YardRuntimeRegistration;
	}

	test("the snapshot orders by descending priority then id", () => {
		const cat = createYardRuntimeCatalog();
		cat.register(runtime({ runtimeId: "b", priority: 1 }));
		cat.register(runtime({ runtimeId: "a", priority: 1 }));
		cat.register(runtime({ runtimeId: "c", priority: 9 }));
		expect(cat.snapshot().runtimes.map((r) => r.runtimeId)).toEqual([
			"c",
			"a",
			"b",
		]);
	});

	test("registering the same id twice replaces it", () => {
		const cat = createYardRuntimeCatalog();
		cat.register(runtime({ runtimeId: "a", version: "1.0.0" }));
		cat.register(runtime({ runtimeId: "a", version: "2.0.0" }));
		expect(cat.snapshot().runtimes).toHaveLength(1);
		expect(cat.snapshot().runtimes[0]?.version).toBe("2.0.0");
	});

	test("approvedForProvider excludes other providers", () => {
		const cat = createYardRuntimeCatalog();
		cat.register(runtime({ runtimeId: "a", providerId: "aws" }));
		cat.register(runtime({ runtimeId: "b", providerId: "gcp" }));
		expect(cat.approvedForProvider("aws").map((r) => r.runtimeId)).toEqual([
			"a",
		]);
	});

	test("approvedForProvider excludes runtimes that are not approved", () => {
		const cat = createYardRuntimeCatalog();
		cat.register(runtime({ runtimeId: "pending", status: "pending" }));
		cat.register(runtime({ runtimeId: "revoked", status: "revoked" }));
		cat.register(runtime({ runtimeId: "ok" }));
		expect(cat.approvedForProvider("aws").map((r) => r.runtimeId)).toEqual([
			"ok",
		]);
	});

	test("approvedForProvider excludes runtimes with no generator connector", () => {
		const cat = createYardRuntimeCatalog();
		cat.register(runtime({ runtimeId: "nogen", generatorConnectorId: "" }));
		cat.register(runtime({ runtimeId: "ok" }));
		expect(cat.approvedForProvider("aws").map((r) => r.runtimeId)).toEqual([
			"ok",
		]);
	});

	test("a default runtime outranks a higher-priority non-default one", () => {
		const cat = createYardRuntimeCatalog();
		cat.register(runtime({ runtimeId: "high", priority: 100 }));
		cat.register(runtime({ runtimeId: "chosen", priority: 0, default: true }));
		expect(cat.approvedForProvider("aws")[0]?.runtimeId).toBe("chosen");
	});

	test("an unknown provider yields nothing rather than everything", () => {
		const cat = createYardRuntimeCatalog();
		cat.register(runtime({ runtimeId: "a" }));
		expect(cat.approvedForProvider("nobody")).toEqual([]);
	});
});

describe("planYardGeneration", () => {
	const REQUESTED_PLACEMENT: YardPlacement = parseYardPlacement({
		providerId: "aws",
	});

	function policy(
		overrides: Partial<YardGenerationPolicy> = {},
	): YardGenerationPolicy {
		return {
			...DEFAULT_YARD_GENERATION_POLICY,
			effect: "allow-if-no-match",
			requireApproval: false,
			requireAttestation: false,
			...overrides,
		};
	}

	function catalogWith(
		...runtimes: readonly Partial<YardRuntimeRegistration>[]
	) {
		const cat = createYardRuntimeCatalog();
		for (const [i, r] of runtimes.entries()) {
			cat.register({
				schemaVersion: "hobo.yard-runtime/v1",
				runtimeId: `rt-${i}`,
				providerId: "aws",
				version: "1.0.0",
				status: "approved",
				priority: 0,
				default: false,
				generatorConnectorId: "conn-1",
				requiredPermissions: [],
				...r,
			} as YardRuntimeRegistration);
		}
		return cat.snapshot();
	}

	function plan(
		overrides: Partial<Parameters<typeof planYardGeneration>[0]> = {},
	) {
		return planYardGeneration({
			ownerTenantId: "t1",
			requestedLayout: REQUESTED_PLACEMENT,
			runtimeCatalog: catalogWith({}),
			policy: policy(),
			allowGenerationRequested: true,
			attemptId: "attempt-1",
			...overrides,
		});
	}

	test("the shipped default policy denies", () => {
		expect(DEFAULT_YARD_GENERATION_POLICY.effect).toBe("deny");
		expect(DEFAULT_YARD_GENERATION_POLICY.requireApproval).toBe(true);
		expect(DEFAULT_YARD_GENERATION_POLICY.requireAttestation).toBe(true);
	});

	test("generation is refused unless the request asked for it", () => {
		const result = plan({ allowGenerationRequested: false });
		expect(result.allowed).toBe(false);
		expect(result.allowed === false && result.reason).toContain(
			"not requested",
		);
	});

	test("a deny policy refuses even when the request asks", () => {
		const result = plan({ policy: policy({ effect: "deny" }) });
		expect(result.allowed).toBe(false);
		expect(result.allowed === false && result.reason).toContain("denies");
	});

	test("a shape with no provider is refused", () => {
		const result = plan({ requestedLayout: parseYardPlacement({}) });
		expect(result.allowed).toBe(false);
		expect(result.allowed === false && result.reason).toContain("providerId");
	});

	test("an explicitly denied provider is refused", () => {
		const result = plan({ policy: policy({ deniedProviderIds: ["aws"] }) });
		expect(result.allowed).toBe(false);
		expect(result.allowed === false && result.reason).toContain("aws");
	});

	test("an allow-list excludes providers not on it", () => {
		expect(
			plan({ policy: policy({ allowedProviderIds: ["gcp"] }) }).allowed,
		).toBe(false);
		expect(
			plan({ policy: policy({ allowedProviderIds: ["aws"] }) }).allowed,
		).toBe(true);
	});

	test("an empty allow-list is not a deny-all", () => {
		expect(plan({ policy: policy({ allowedProviderIds: [] }) }).allowed).toBe(
			true,
		);
	});

	test("a denied runtime is excluded from candidates", () => {
		const result = plan({
			runtimeCatalog: catalogWith({ runtimeId: "banned" }),
			policy: policy({ deniedRuntimeIds: ["banned"] }),
		});
		expect(result.allowed).toBe(false);
	});

	test("a connector allow-list excludes runtimes using other connectors", () => {
		const denied = plan({
			runtimeCatalog: catalogWith({ generatorConnectorId: "conn-other" }),
			policy: policy({ allowedConnectorIds: ["conn-1"] }),
		});
		expect(denied.allowed).toBe(false);

		const allowed = plan({
			policy: policy({ allowedConnectorIds: ["conn-1"] }),
		});
		expect(allowed.allowed).toBe(true);
	});

	test("an empty catalog is refused with an actionable reason", () => {
		const result = plan({ runtimeCatalog: catalogWith() });
		expect(result.allowed).toBe(false);
		expect(result.allowed === false && result.reason).toContain("aws");
	});

	test("a catalog with only unapproved runtimes is refused", () => {
		const result = plan({
			runtimeCatalog: catalogWith({ status: "pending" }),
		});
		expect(result.allowed).toBe(false);
	});

	test("an allowed plan names the winning runtime and its connector", () => {
		const result = plan();
		expect(result.allowed).toBe(true);
		if (!result.allowed) return;
		expect(result.plan.providerId).toBe("aws");
		expect(result.plan.generatorConnectorId).toBe("conn-1");
		expect(result.plan.credentialScopeRef).toBe("scope://conn-1/aws");
	});

	test("the default runtime wins over a higher-priority one", () => {
		const result = plan({
			runtimeCatalog: catalogWith(
				{ runtimeId: "high", priority: 100 },
				{ runtimeId: "chosen", default: true },
			),
		});
		expect(result.allowed === true && result.runtime.runtimeId).toBe("chosen");
	});

	test.each([
		["same inputs", {}, {}, true],
		[
			"attempt id ignored",
			{ attemptId: "attempt-1" },
			{ attemptId: "attempt-2" },
			true,
		],
		["default env equivalent", {}, { brokerEnvironmentId: "default" }, true],
		[
			"different tenant",
			{ ownerTenantId: "t1" },
			{ ownerTenantId: "t2" },
			false,
		],
		[
			"different env",
			{ brokerEnvironmentId: "staging" },
			{ brokerEnvironmentId: "production" },
			false,
		],
		[
			"different runtime version",
			{ runtimeCatalog: catalogWith({ version: "1.0.0" }) },
			{ runtimeCatalog: catalogWith({ version: "2.0.0" }) },
			false,
		],
	])("idempotency key (%s)", (_label, left, right, same) => {
		const a = plan(left);
		const b = plan(right);
		expect(a.allowed && b.allowed).toBe(true);
		if (!a.allowed || !b.allowed) return;
		if (same) expect(a.plan.idempotencyKey).toBe(b.plan.idempotencyKey);
		else expect(a.plan.idempotencyKey).not.toBe(b.plan.idempotencyKey);
	});

	test("derived expectedYardId, planHash, and denial policyId", () => {
		const ok = plan();
		expect(ok.allowed).toBe(true);
		if (ok.allowed) {
			expect(ok.plan.expectedYardId).toBe(
				`yard:gen-${ok.plan.idempotencyKey.slice(7, 23)}`,
			);
			expect(ok.plan.planHash).toMatch(/^sha256:[0-9a-f]{64}$/);
		}
		expect(
			plan({ policy: policy({ id: "policy-under-test", effect: "deny" }) })
				.policyId,
		).toBe("policy-under-test");
	});
});

describe("the generation saga", () => {
	const planFor = (key: string, connectorId = "conn-1"): YardGenerationPlan =>
		Object.freeze({
			schemaVersion: "hobo.yard-generation-plan/v1",
			attemptId: `attempt-${key}`,
			idempotencyKey: `sha256:${key.padEnd(64, "0")}`,
			requestedLayout: parseYardPlacement({ providerId: "aws" }),
			requestedLayoutHash: contentHashOf({ providerId: "aws" }),
			runtimeId: "rt-0",
			providerId: "aws",
			generatorConnectorId: connectorId,
			expectedYardId: "yard:gen-test",
			requiredPermissions: [],
			credentialScopeRef: "scope://conn-1/aws",
			inputs: { ownerTenantId: "t1", providerId: "aws", runtimeId: "rt-0" },
			planHash: contentHashOf({ key }),
		}) as YardGenerationPlan;

	const makeConnector = (overrides: Partial<YardGenerationConnector> = {}) => {
		const impl = {
			id: "conn-1",
			kind: "test",
			provisionCalls: 0,
			plan: () => planFor("a"),
			async provision(p: YardGenerationPlan) {
				impl.provisionCalls += 1;
				return Object.freeze({
					attemptId: p.attemptId,
					status: "ready" as const,
					externalRefs: Object.freeze({}),
					outputHash: contentHashOf({ a: 1 }),
				});
			},
			async inspect(attemptId: string) {
				return Object.freeze({
					attemptId,
					status: "ready" as const,
					externalRefs: Object.freeze({}),
					outputHash: contentHashOf({ inspected: true }),
				});
			},
			...overrides,
		};
		return impl as YardGenerationConnector & { provisionCalls: number };
	};
	const saga = (c: YardGenerationConnector) =>
		createYardGenerationSaga({
			authorizePlan: () => true,
			connectors: new Map([[c.id, c]]),
		});

	test("handles missing connector and unstarted inspect key", async () => {
		const s = createYardGenerationSaga({
			authorizePlan: () => true,
			connectors: new Map(),
		});
		expect(s.inspect("nope")).toBeUndefined();
		const res = await s.run(planFor("a"));
		expect(res.status).toBe("failed");
		expect(res.failure).toMatchObject({
			code: "connector-missing",
			retryable: false,
		});
	});

	test("provisions once per key, caches result, and reprovisions distinct keys", async () => {
		const c = makeConnector();
		const s = saga(c);
		expect((await s.run(planFor("a"))).status).toBe("ready");
		await s.run(planFor("a"));
		expect(c.provisionCalls).toBe(1);
		expect(s.inspect(planFor("a").idempotencyKey)?.status).toBe("ready");
		await s.run(planFor("b"));
		expect(c.provisionCalls).toBe(2);
	});

	test("caches terminal failures, an in-flight attempt is resumed through inspect, and fails cleanly if connector vanishes", async () => {
		let calls = 0;
		const failConn = makeConnector({
			async provision(p: YardGenerationPlan) {
				calls += 1;
				return Object.freeze({
					attemptId: p.attemptId,
					status: "failed" as const,
					externalRefs: Object.freeze({}),
					outputHash: contentHashOf({ f: 1 }),
					failure: Object.freeze({
						code: "quota",
						message: "no capacity",
						retryable: true,
					}),
				});
			},
		});
		const failSaga = saga(failConn);
		expect((await failSaga.run(planFor("a"))).status).toBe("failed");
		expect((await failSaga.run(planFor("a"))).status).toBe("failed");
		expect(calls).toBe(1);

		let provisions = 0;
		let inspects = 0;
		const resumeConn = makeConnector({
			async provision(p: YardGenerationPlan) {
				provisions += 1;
				return Object.freeze({
					attemptId: p.attemptId,
					status: "started" as const,
					externalRefs: Object.freeze({}),
					outputHash: contentHashOf({ s: 1 }),
				});
			},
			async inspect(attemptId: string) {
				inspects += 1;
				return Object.freeze({
					attemptId,
					status: "ready" as const,
					externalRefs: Object.freeze({}),
					outputHash: contentHashOf({ i: 1 }),
				});
			},
		});
		const resumeSaga = saga(resumeConn);
		expect((await resumeSaga.run(planFor("a"))).status).toBe("started");
		expect((await resumeSaga.run(planFor("a"))).status).toBe("ready");
		expect([provisions, inspects]).toEqual([1, 1]);

		const mapConn = makeConnector({
			async provision(p: YardGenerationPlan) {
				return Object.freeze({
					attemptId: p.attemptId,
					status: "started" as const,
					externalRefs: Object.freeze({}),
					outputHash: contentHashOf({ s: 1 }),
				});
			},
		});
		const connectors = new Map([[mapConn.id, mapConn]]);
		const vanished = createYardGenerationSaga({
			authorizePlan: () => true,
			connectors,
		});
		await vanished.run(planFor("a"));
		connectors.delete(mapConn.id);
		const missing = await vanished.run(planFor("a"));
		expect(missing.status).toBe("failed");
		expect(missing.failure?.code).toBe("connector-missing");
	});

	test("normalizes provisioned result to registered", async () => {
		const c = makeConnector({
			async provision(p: YardGenerationPlan) {
				return Object.freeze({
					attemptId: p.attemptId,
					status: "provisioned" as const,
					externalRefs: Object.freeze({}),
					outputHash: contentHashOf({ p: 1 }),
				});
			},
		});
		expect((await saga(c).run(planFor("a"))).status).toBe("registered");
	});
});

describe("localYardInstance", () => {
	test("defaults, overrides, empty residency, and frozen nested fields", () => {
		const def = localYardInstance({
			yardId: "yard:local",
			ownerTenantId: "t1",
			providerId: "local",
		});
		expect(def).toMatchObject({
			status: "ready",
			runtimeId: "local-runtime",
			layout: {
				regions: ["local"],
				residency: [],
				componentHosts: ["local", "wasm", "oci"],
			},
		});
		expect([
			Object.isFrozen(def),
			Object.isFrozen(def.layout),
			Object.isFrozen(def.capacity),
		]).toEqual([true, true, true]);
		const custom = localYardInstance({
			yardId: "yard:local",
			ownerTenantId: "t1",
			providerId: "local",
			runtimeId: "custom-rt",
			regions: ["eu-west"],
			residency: ["eu"],
			componentHosts: ["wasm"],
			capabilities: ["host:wasm"],
		});
		expect(custom).toMatchObject({
			runtimeId: "custom-rt",
			capabilities: ["host:wasm"],
			layout: {
				regions: ["eu-west"],
				residency: ["eu"],
				componentHosts: ["wasm"],
			},
		});
	});
});
