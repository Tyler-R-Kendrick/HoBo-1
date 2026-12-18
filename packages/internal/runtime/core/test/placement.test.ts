import {
	CELLD_ACTOR_CAPABILITIES,
	NATIVE_ACTOR_CAPABILITIES,
	parseActorRequirements,
	RIVET_ACTOR_CAPABILITIES,
} from "@hobo/core";
import { describe, expect, it } from "vitest";
import { resolveActorPlacement } from "../src/placement.js";
import type { ActorHost } from "../src/ports.js";

function stubHost(label: string): ActorHost {
	return {
		acquire(key) {
			return {
				key,
				holderId: label,
				fenceToken: 1n,
				expiresAt: new Date().toISOString(),
				release() {},
			};
		},
		state() {
			return {
				append: () => ({ streamId: "s", seq: 1, fenceToken: 1n }),
				read: () => ({ streamId: "s", seq: 0, state: {} as never }),
			};
		},
	};
}

describe("resolveActorPlacement", () => {
	const native = stubHost("native");
	const dapr = stubHost("dapr");
	const rivet = stubHost("rivet");
	const celld = stubHost("celld");

	it("defaults to native (ADR-0031)", () => {
		const r = resolveActorPlacement({ nativeHost: native });
		expect(r.mode).toBe("native");
		expect(r.source).toBe("default");
		expect(r.host).toBe(native);
	});

	const actorRequirements = parseActorRequirements({
		concurrency: "serial",
		commit: "before-ack",
		inbox: "none",
		placement: { movableWithinFleet: false, regionPinned: false },
		websocketHibernation: "none",
		tenantIsolation: "trusted",
	});

	it("checks the selected host against the actor requirements", () => {
		const input = {
			nativeHost: native,
			actorRequirements,
			hostCapabilities: { native: NATIVE_ACTOR_CAPABILITIES },
		};
		expect(resolveActorPlacement(input).host).toBe(native);
		expect(() =>
			resolveActorPlacement({
				...input,
				actorRequirements: {
					...actorRequirements,
					websocketHibernation: "required",
				},
			}),
		).toThrow(/WEBSOCKET/u);
	});

	it("refuses missing or mismatched evidence for the chosen Camp host", () => {
		const input = {
			nativeHost: native,
			rivetHost: rivet,
			campRuntimeRequirements: ["rivet"],
			actorRequirements,
		};
		expect(() => resolveActorPlacement(input)).toThrow(
			/no matching capability evidence/u,
		);
		expect(() =>
			resolveActorPlacement({
				...input,
				hostCapabilities: { rivet: NATIVE_ACTOR_CAPABILITIES },
			}),
		).toThrow(/no matching capability evidence/u);
		expect(
			resolveActorPlacement({
				...input,
				hostCapabilities: { rivet: RIVET_ACTOR_CAPABILITIES },
			}).host,
		).toBe(rivet);
	});

	it("checks experimental opt-in after explicit placement", () => {
		const input = {
			explicit: "celld",
			nativeHost: native,
			celldHost: celld,
			actorRequirements,
			hostCapabilities: { celld: CELLD_ACTOR_CAPABILITIES },
		};
		expect(() => resolveActorPlacement(input)).toThrow(/EXPERIMENTAL_DENIED/u);
		expect(
			resolveActorPlacement({ ...input, allowExperimentalActors: true }).host,
		).toBe(celld);
	});

	it("selects dapr from camp runtime requirements", () => {
		const r = resolveActorPlacement({
			nativeHost: native,
			daprHost: dapr,
			campRuntimeRequirements: ["dapr"],
		});
		expect(r.mode).toBe("dapr");
		expect(r.host).toBe(dapr);
		expect(r.source).toBe("camp-runtime");
	});

	it("selects rivet from camp runtime requirements", () => {
		const r = resolveActorPlacement({
			nativeHost: native,
			rivetHost: rivet,
			campRuntimeRequirements: ["runtime-rivet"],
		});
		expect(r.mode).toBe("rivet");
		expect(r.host).toBe(rivet);
		expect(r.source).toBe("camp-runtime");
	});

	it("prefers rivet over dapr when both appear in requirements", () => {
		const r = resolveActorPlacement({
			nativeHost: native,
			daprHost: dapr,
			rivetHost: rivet,
			campRuntimeRequirements: ["dapr", "rivet"],
		});
		expect(r.mode).toBe("rivet");
		expect(r.host).toBe(rivet);
	});

	it("explicit native wins over camp rivet", () => {
		const r = resolveActorPlacement({
			explicit: "native",
			nativeHost: native,
			rivetHost: rivet,
			campRuntimeRequirements: ["rivet"],
		});
		expect(r.mode).toBe("native");
		expect(r.host).toBe(native);
	});

	it("selects celld from camp runtime requirements", () => {
		const r = resolveActorPlacement({
			nativeHost: native,
			celldHost: celld,
			campRuntimeRequirements: ["runtime-celld"],
		});
		expect(r.mode).toBe("celld");
		expect(r.host).toBe(celld);
	});

	it("explicit celld fails closed when host missing", () => {
		expect(() =>
			resolveActorPlacement({
				explicit: "celld",
				nativeHost: native,
			}),
		).toThrow(/celld-backed ActorHost/);
	});

	it("explicit rivet fails closed when host missing", () => {
		expect(() =>
			resolveActorPlacement({
				explicit: "rivet",
				nativeHost: native,
			}),
		).toThrow(/Rivet-backed ActorHost/);
	});

	it("fails closed when dapr required but host missing", () => {
		expect(() =>
			resolveActorPlacement({
				nativeHost: native,
				campRuntimeRequirements: ["dapr"],
			}),
		).toThrow(/Dapr ActorHost/);
	});
});
