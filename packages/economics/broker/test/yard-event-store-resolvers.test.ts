import { YARD_GENERATION_CONNECTORS } from "@hobo/cloud-catalog/broker";

import { describe, expect, it } from "vitest";
import { isJsonObject, type JsonObject } from "../src/json.js";

import {
	createEventStoreFoldResolverRegistry,
	createGenerationSignalResolver,
	createLocalYardEventStoreFoldResolver,
	createYardEventStoreFoldResolver,
	defaultNormalize,
	EVENT_STORE_SLOT,
	isProviderNativeSignal,
	createDefaultEventStoreFoldResolvers as localFoldResolvers,
	type ProviderNativeSignal,
} from "../src/yard-placement/event-store-resolvers.js";
import { YARD_EVENTS } from "../src/yard-placement/events.js";

const AT = "2026-01-01T00:00:00.000Z";

const signal = (
	kind: string,
	payload: JsonObject = {},
	providerId = "local",
): ProviderNativeSignal =>
	({ providerId, kind, payload, observedAt: AT }) as ProviderNativeSignal;

describe("isProviderNativeSignal", () => {
	it("accepts a well-formed signal", () => {
		expect(isProviderNativeSignal(signal("yard.ready"))).toBe(true);
	});

	it.each([
		["null", null],
		["undefined", undefined],
		["a string", "signal"],
		["a number", 7],
		["a missing providerId", { kind: "k", payload: {} }],
		["a missing kind", { providerId: "p", payload: {} }],
		["a non-string kind", { providerId: "p", kind: 1, payload: {} }],
		["a null payload", { providerId: "p", kind: "k", payload: null }],
		["a non-object payload", { providerId: "p", kind: "k", payload: "x" }],
		["a missing payload", { providerId: "p", kind: "k" }],
	])("rejects %s", (_label, value) => {
		expect(isProviderNativeSignal(value)).toBe(false);
	});

	it("accepts an array payload, since arrays are objects", () => {
		expect(
			isProviderNativeSignal({ providerId: "p", kind: "k", payload: [] }),
		).toBe(true);
	});
});

describe("defaultNormalize", () => {
	it("maps registration signals under either spelling", () => {
		for (const kind of ["yard.registered", "controlPlane.registered"]) {
			const [event] = defaultNormalize(signal(kind, { yardId: "y1" }));
			expect(event?.type).toBe(YARD_EVENTS.Registered);
		}
	});

	it("maps readiness signals under either spelling", () => {
		for (const kind of ["yard.ready", "controlPlane.ready"]) {
			const [event] = defaultNormalize(signal(kind, { yardId: "y1" }));
			expect(event?.type).toBe(YARD_EVENTS.Ready);
			expect(event?.data).toMatchObject({ yardId: "y1" });
		}
	});

	it("falls back from yardId to id when naming a yard", () => {
		const [event] = defaultNormalize(signal("yard.ready", { id: "y2" }));
		expect(event?.data).toMatchObject({ yardId: "y2" });
	});

	it("includes attemptId only when the payload carries one", () => {
		const [with_] = defaultNormalize(
			signal("yard.ready", { yardId: "y1", attemptId: "a1" }),
		);
		expect(with_?.data).toMatchObject({ attemptId: "a1" });
		const [without] = defaultNormalize(signal("yard.ready", { yardId: "y1" }));
		expect(without?.data).not.toHaveProperty("attemptId");
	});

	it("maps the attestation pair to distinct events", () => {
		expect(defaultNormalize(signal("yard.attesting"))[0]?.type).toBe(
			YARD_EVENTS.AttestationStarted,
		);
		expect(defaultNormalize(signal("yard.attested"))[0]?.type).toBe(
			YARD_EVENTS.Attested,
		);
	});

	it("honours observedAt rather than stamping the wall clock", () => {
		const [event] = defaultNormalize(signal("yard.ready", { yardId: "y" }));
		expect(event?.occurredAt).toBe(AT);
	});

	it("stamps a wall-clock time when the signal carries none", () => {
		const [event] = defaultNormalize({
			providerId: "local",
			kind: "yard.ready",
			payload: { yardId: "y" },
		} as ProviderNativeSignal);
		expect(() => new Date(event?.occurredAt ?? "").toISOString()).not.toThrow();
	});
});

describe("resolver descriptor & foldAll", () => {
	const resolver = createYardEventStoreFoldResolver({
		providerId: "acme",
		resolverId: "acme.yard.event-store/v1",
	});
	const local = createLocalYardEventStoreFoldResolver();

	it("builds a frozen descriptor with slot, version, and provider refs", () => {
		expect([
			Object.isFrozen(resolver),
			Object.isFrozen(resolver.descriptor),
		]).toEqual([true, true]);
		expect(resolver.descriptor).toMatchObject({
			slot: EVENT_STORE_SLOT,
			primitiveKind: "yard",
			providerId: "acme",
			version: "1",
			implementationRef: "acme/resolvers/event-store-fold",
		});
		expect(resolver.descriptor.remediation).toContain("acme");
		expect(
			createYardEventStoreFoldResolver({
				providerId: "acme",
				resolverId: "acme.yard.event-store/v2",
				version: "2",
			}).descriptor.version,
		).toBe("2");
	});

	it("folds empty, mixed signals/events, seq numbering, explicit seq, afterFold, and immutability", () => {
		expect(local.foldAll("broker-1", [])).toEqual(
			local.initialState("broker-1"),
		);
		const mixed = local.foldAll("b", [
			signal("componentHost.ready", { yardId: "y1" }),
			{ type: YARD_EVENTS.Ready, data: { yardId: "y1" } } as never,
		]);
		expect(mixed.brokerId).toBe("b");
		expect(Object.keys(mixed.yards)).toContain("y1");
		expect(
			local.foldAll("b", [
				signal("componentHost.ready", { yardId: "y1" }),
				signal("yard.attesting", { yardId: "y1" }),
			]).seq,
		).toBe(3);
		expect(
			local.foldAll("b", [
				{ type: YARD_EVENTS.Ready, data: { yardId: "y" }, seq: 99 } as never,
			]).seq,
		).toBe(99);

		let calls = 0;
		const counting = createYardEventStoreFoldResolver({
			providerId: "acme",
			resolverId: "acme.yard.event-store/v1",
			afterFold: (state) => {
				calls += 1;
				return state;
			},
		});
		counting.foldAll("b", [
			signal("yard.registered", { yardId: "y1" }, "acme"),
			signal("yard.ready", { yardId: "y1" }, "acme"),
		]);
		expect(calls).toBe(2);

		const plain = resolver.foldAll("b", [
			signal("yard.registered", { yardId: "y" }, "acme"),
		]);
		expect(plain.seq).toBe(1);
		expect(Object.keys(plain.yards)).toContain("y");

		const initial = local.initialState("b");
		const folded = local.foldAll("b", [
			signal("componentHost.ready", { yardId: "y1" }),
		]);
		expect(initial.seq).toBe(0);
		expect(initial.yards).toEqual({});
		expect(folded.seq).toBeGreaterThan(0);
	});
});

describe("local, cloud, and default resolver registry", () => {
	const local = createLocalYardEventStoreFoldResolver();
	const layoutHosts = (extra: Record<string, readonly string[]> = {}) => {
		const [reg] = local.normalize(signal("componentHost.ready", extra));
		if (
			!isJsonObject(reg?.data) ||
			!isJsonObject(reg.data.yard) ||
			!isJsonObject(reg.data.yard.layout)
		) {
			throw new Error("expected yard layout");
		}
		return reg.data.yard.layout.componentHosts;
	};

	it("lowers componentHost.ready defaults, host overrides, fallthroughs, and provider aliases", () => {
		expect(
			local
				.normalize(signal("componentHost.ready", { yardId: "y1" }))
				.map((e) => e.type),
		).toEqual([YARD_EVENTS.Registered, YARD_EVENTS.Ready]);
		expect(
			local.normalize(signal("componentHost.ready"))[1]?.data,
		).toMatchObject({ yardId: "yard:local" });
		expect(layoutHosts()).toEqual(["local", "wasm", "oci"]);
		expect(layoutHosts({ componentHosts: ["wasm"] })).toEqual(["wasm"]);
		expect(
			local.normalize(signal("yard.attested", { yardId: "y" }))[0]?.type,
		).toBe(YARD_EVENTS.Attested);

		const aliased = createLocalYardEventStoreFoldResolver(
			"@hobo/provider-local-host",
		);
		expect(aliased.providerId).toBe("@hobo/provider-local-host");
		expect(aliased.descriptor.id).toBe(
			"@hobo/provider-local-host.yard.event-store/v1",
		);
	});

	it.each([
		{
			name: "azure",
			resolver: createGenerationSignalResolver(
				YARD_GENERATION_CONNECTORS.azure,
			),
			started: [
				"resourceGroup.created",
				"Microsoft.Resources/resourceGroups/write",
			],
			provisioned: [
				"managedEnvironment.created",
				"Microsoft.App/managedEnvironments/write",
			],
		},
		{
			name: "aws",
			resolver: createGenerationSignalResolver(YARD_GENERATION_CONNECTORS.aws),
			started: ["vpc.created", "ec2:CreateVpc"],
			provisioned: ["ecs.cluster.created", "ecs:CreateCluster"],
		},
		{
			name: "gcp",
			resolver: createGenerationSignalResolver(YARD_GENERATION_CONNECTORS.gcp),
			started: ["network.created", "compute.networks.create"],
			provisioned: ["cloudRun.service.created", "run.services.create"],
		},
	])("$name maps generation start, provisioned, and fallback signals", ({
		name,
		resolver,
		started,
		provisioned,
	}) => {
		expect(resolver.providerId).toBe(name);
		expect(resolver.descriptor.id).toBe(`${name}.yard.event-store/v1`);
		for (const kind of started) {
			expect(resolver.normalize(signal(kind, {}, name))[0]).toMatchObject({
				type: YARD_EVENTS.GenerationProgressed,
				data: { providerId: name, status: "started" },
			});
		}
		for (const kind of provisioned) {
			expect(resolver.normalize(signal(kind, {}, name))[0]?.type).toBe(
				YARD_EVENTS.GenerationProvisioned,
			);
		}
		expect(
			resolver.normalize(signal("yard.attested", { yardId: "y" }, name))[0]
				?.type,
		).toBe(YARD_EVENTS.Attested);
	});

	it("registers defaults cleanly, keeps latest on duplicate, and freezes collections", () => {
		const defaults = localFoldResolvers(
			Object.values(YARD_GENERATION_CONNECTORS).map(
				createGenerationSignalResolver,
			),
		);
		expect(defaults.map((r) => r.providerId)).toEqual([
			"local",
			"@hobo/provider-local-host",
			"azure",
			"aws",
			"gcp",
		]);
		expect(Object.isFrozen(defaults)).toBe(true);
		const ids = defaults.map((r) => r.descriptor.id);
		expect(new Set(ids).size).toBe(ids.length);

		const registry = createEventStoreFoldResolverRegistry(defaults);
		expect(registry.get("aws")?.providerId).toBe("aws");
		expect(registry.get("nonesuch")).toBeUndefined();
		expect(Object.isFrozen(registry.all())).toBe(true);
		expect(Object.isFrozen(registry.descriptors())).toBe(true);

		const dup = createEventStoreFoldResolverRegistry([
			createYardEventStoreFoldResolver({
				providerId: "dup",
				resolverId: "dup.yard.event-store/v1",
			}),
			createYardEventStoreFoldResolver({
				providerId: "dup",
				resolverId: "dup.yard.event-store/v2",
				version: "2",
			}),
		]);
		expect(dup.get("dup")?.descriptor.version).toBe("2");
		expect(dup.all()).toHaveLength(1);
		expect(dup.descriptors()).toHaveLength(2);
	});
});
