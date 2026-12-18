import type { JsonObject } from "@hobo/core/json";
import { isJsonObject, isJsonString } from "@hobo/core/json-value";
import type {
	NormalizedYardEvent,
	YardSignal,
} from "@hobo/core/provider-mapping";
import { describe, expect, it } from "vitest";
export function describeYardEventFold<P extends string>({
	id,
	normalize,
	descriptor: fold,
	resolverId,
	progress,
	provisioned,
	readySignal,
	provisionedKey,
	readyKey,
	defaultRegion,
}: {
	id: P;
	normalize: (signal: YardSignal<P>) => readonly NormalizedYardEvent[];
	descriptor: () => {
		id: string;
		providerId: P;
		primitiveKind: string;
		slot: string;
		requiresCapabilities: readonly string[];
		providesCapabilities: readonly string[];
	};
	resolverId: string;
	progress: [string, ...string[]];
	provisioned: [string, ...string[]];
	provisionedKey: string;
	readyKey: string;
	defaultRegion: string;
	readySignal: string;
}) {
	const AT = "2026-01-01T00:00:00.000Z";

	const signal = (kind: string, payload: JsonObject = {}) => ({
		providerId: id,
		kind,
		payload,
		observedAt: AT,
	});

	describe(`${id} generation progress`, () => {
		it("uses the native identifiers and region when the caller supplies no overrides", () => {
			const [provisionedEvent] = normalize(
				signal(provisioned[0], { [provisionedKey]: "provisioned" }),
			);
			expect(provisionedEvent?.data.yardId).toBe("provisioned");
			const [registered, started] = normalize(
				signal(readySignal, { [readyKey]: "native" }),
			);
			expect(registered?.data).toMatchObject({
				yard: {
					providerId: id,
					yardId: "native",
					layout: { regions: [defaultRegion] },
				},
			});
			expect(started?.data.yardId).toBe("native");
		});
		it.each(progress)("maps %s to a started GenerationProgressed", (kind) => {
			const [event, ...rest] = normalize(
				signal(kind, { attemptId: "a1", idempotencyKey: "k1" }),
			);
			expect(rest).toEqual([]);
			expect(event?.type).toBe("yard.GenerationProgressed");
			expect(event?.data).toMatchObject({
				attemptId: "a1",
				idempotencyKey: "k1",
				providerId: id,
				status: "started",
			});
			expect(event?.occurredAt).toBe(AT);
		});

		it.each(provisioned)("maps %s to GenerationProvisioned", (kind) => {
			const [event, ...rest] = normalize(
				signal(kind, { attemptId: "a1", idempotencyKey: "k1" }),
			);
			expect(rest).toEqual([]);
			expect(event?.type).toBe("yard.GenerationProvisioned");
			expect(event?.data).toMatchObject({
				attemptId: "a1",
				providerId: id,
			});
		});

		it("defaults missing identifiers to empty strings rather than undefined", () => {
			const [event] = normalize(signal(progress[0]));
			expect(event?.data).toMatchObject({ attemptId: "", idempotencyKey: "" });
		});
	});

	describe(`${id} readiness fan-out`, () => {
		const ready = () =>
			normalize(signal(readySignal, { yardId: "y1", attemptId: "a1" }));

		it("emits registration, attestation and readiness in order", () => {
			expect(ready().map((e) => e.type)).toEqual([
				"yard.Registered",
				"yard.AttestationStarted",
				"yard.Attested",
				"yard.Ready",
			]);
		});

		it("threads the same yardId through every emitted event", () => {
			const [, started, attested, done] = ready();
			expect(started?.data).toMatchObject({ yardId: "y1" });
			expect(attested?.data).toMatchObject({ yardId: "y1" });
			expect(done?.data).toMatchObject({ yardId: "y1", attemptId: "a1" });
		});

		it("stamps every event with the observed time, not the wall clock", () => {
			for (const event of ready()) expect(event.occurredAt).toBe(AT);
		});

		it("registers a yard instance carrying this provider's id", () => {
			const [registered] = ready();
			if (registered === undefined) {
				throw new Error("expected a registered event");
			}
			const yard = registered.data.yard;
			if (!isJsonObject(yard)) {
				throw new Error("expected a yard instance");
			}
			expect(yard.providerId).toBe(id);
			expect(yard.schemaVersion).toBe("hobo.yard-instance/v1");
			expect(yard.status).toBe("registering");
			expect(Array.isArray(yard.capabilities)).toBe(true);
		});
	});

	describe(`${id} failure`, () => {
		it("carries the caller's code, message and retryable flag", () => {
			const [event] = normalize(
				signal("generation.failed", {
					attemptId: "a1",
					code: "quota",
					message: "out of quota",
					retryable: true,
				}),
			);
			expect(event?.type).toBe("yard.GenerationFailed");
			expect(event?.data).toMatchObject({
				providerId: id,
				failure: { code: "quota", message: "out of quota", retryable: true },
			});
		});

		it("falls back to a provider-specific code when none is supplied", () => {
			const [event] = normalize(signal("generation.failed"));
			if (event === undefined) {
				throw new Error("expected a failure event");
			}
			const failure = event.data.failure;
			if (!isJsonObject(failure) || !isJsonString(failure.code)) {
				throw new Error("expected a failure code");
			}
			expect(failure.code).toBe(`${id}-generation-failed`);
		});

		it("treats retryable as strictly boolean true, not merely truthy", () => {
			for (const retryable of ["true", 1, { flagged: true }, null] as const) {
				const [event] = normalize(signal("generation.failed", { retryable }));
				if (event === undefined) {
					throw new Error("expected a failure event");
				}
				const failure = event.data.failure;
				if (!isJsonObject(failure)) {
					throw new Error("expected a failure payload");
				}
				expect(failure.retryable).toBe(false);
			}
			const [missing] = normalize(signal("generation.failed"));
			if (missing === undefined) {
				throw new Error("expected a failure event");
			}
			const missingFailure = missing.data.failure;
			if (!isJsonObject(missingFailure)) {
				throw new Error("expected a failure payload");
			}
			expect(missingFailure.retryable).toBe(false);
		});
	});

	describe(`${id} unrecognized signals`, () => {
		it("normalizes rather than dropping, preserving kind and payload", () => {
			const [event, ...rest] = normalize(
				signal("something.unheard.of", { a: 1 }),
			);
			expect(rest).toEqual([]);
			expect(event?.type).toBe("yard.ProviderSignalNormalized");
			expect(event?.data).toMatchObject({
				providerId: id,
				kind: "something.unheard.of",
				payload: { a: 1 },
			});
		});

		it("stamps a wall-clock time when the signal carries none", () => {
			const [event] = normalize({
				providerId: id,
				kind: "unknown",
				payload: {},
			});
			expect(() =>
				new Date(event?.occurredAt ?? "").toISOString(),
			).not.toThrow();
		});
	});

	describe(`${id} fold descriptor`, () => {
		it("is frozen, so a caller cannot mutate the registry's view of it", () => {
			expect(Object.isFrozen(fold())).toBe(true);
		});

		it("advertises the event-store slot under the pinned resolver id", () => {
			const descriptor = fold();
			expect(descriptor.id).toBe(resolverId);
			expect(descriptor.providerId).toBe(id);
			expect(descriptor.primitiveKind).toBe("yard");
			expect(descriptor.slot).toBe("event-store");
			expect(descriptor.requiresCapabilities).toContain("event-store");
			expect(descriptor.providesCapabilities).toContain("event-store");
		});

		it("keeps the resolver id stable, because stored events name it", () => {
			expect(resolverId).toBe(`${id}.yard.event-store/v1`);
		});
	});
}
