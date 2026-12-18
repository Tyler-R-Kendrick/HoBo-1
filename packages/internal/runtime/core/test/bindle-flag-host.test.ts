import { describe, expect, it } from "vitest";
import {
	type AsyncFlagWitHost,
	createBindleFlagScope,
} from "../src/bindle-flag-host.js";

const graph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: { kind: "web", name: "web", declaredAllow: [], dependsOn: ["flag"] },
		checkout: {
			kind: "flag",
			name: "checkout",
			declaredAllow: ["eval"],
			dependsOn: [],
		},
	},
	edges: [{ from: "web", to: "checkout" }],
};
const request = {
	fallback: false,
	context: {
		targetingKey: "user-1",
		attributes: [{ key: "region", value: "west" }],
	},
};
const denied = (val: string) => ({ tag: "denied", val });
const port = (
	evaluateBoolean: AsyncFlagWitHost["evaluateBoolean"],
): AsyncFlagWitHost => ({ evaluateBoolean });
const options = { maxInFlight: 1, timeoutMs: 5000, verify: () => true };

describe("provider-neutral asynchronous flag scope", () => {
	it("preserves evaluated and fallback outcomes without inventing revision metadata", async () => {
		let calls = 0;
		const scope = createBindleFlagScope(
			graph,
			"checkout",
			port(async (input) => {
				expect(input).toEqual(request);
				calls++;
				return calls === 1
					? { tag: "evaluated", val: { value: true, variant: "enabled" } }
					: {
							tag: "fallback",
							val: { value: false, reason: "provider-error" },
						};
			}),
			options,
		);
		expect(await scope.wit.evaluateBoolean(request)).toEqual({
			tag: "evaluated",
			val: { value: true, variant: "enabled" },
		});
		expect(await scope.wit.evaluateBoolean(request)).toEqual({
			tag: "fallback",
			val: { value: false, reason: "provider-error" },
		});
	});

	it("rejects malformed requests and contradictory fallback results", async () => {
		let calls = 0;
		const scope = createBindleFlagScope(
			graph,
			"checkout",
			port(async () => {
				calls++;
				return { tag: "fallback", val: { value: true } };
			}),
			options,
		);
		expect(
			await scope.wit.evaluateBoolean({
				...request,
				context: {
					attributes: Array.from({ length: 33 }, (_, index) => ({
						key: String(index),
						value: "v",
					})),
				},
			}),
		).toEqual(denied("invalid-argument"));
		expect(
			await scope.wit.evaluateBoolean({
				...request,
				context: {
					attributes: [
						{ key: "same", value: "a" },
						{ key: "same", value: "b" },
					],
				},
			}),
		).toEqual(denied("invalid-argument"));
		expect(calls).toBe(0);
		expect(await scope.wit.evaluateBoolean(request)).toEqual(
			denied("unavailable"),
		);
	});

	it("enforces evaluation permission and verifies before dispatch and disclosure", async () => {
		const phases: string[] = [];
		const scope = createBindleFlagScope(
			graph,
			"checkout",
			port(async () => ({ tag: "evaluated", val: { value: true } })),
			{
				...options,
				verify: (claim) => {
					phases.push(claim.phase);
					return claim.phase === "dispatch";
				},
			},
		);
		expect(await scope.wit.evaluateBoolean(request)).toEqual(
			denied("unavailable"),
		);
		expect(phases).toEqual(["dispatch", "disclose"]);
		const changesOnly = {
			...graph,
			resources: {
				...graph.resources,
				checkout: { ...graph.resources.checkout, declaredAllow: ["change"] },
			},
		};
		const blocked = createBindleFlagScope(
			changesOnly,
			"checkout",
			port(async () => {
				throw new Error("unexpected dispatch");
			}),
			options,
		);
		expect(await blocked.wit.evaluateBoolean(request)).toEqual(
			denied("forbidden"),
		);
	});

	it("reserves capacity before verification and quarantines asynchronous verification", async () => {
		let nested: Promise<unknown> | undefined;
		let scope: ReturnType<typeof createBindleFlagScope>;
		scope = createBindleFlagScope(
			graph,
			"checkout",
			port(async () => ({ tag: "evaluated", val: { value: true } })),
			{
				...options,
				verify: (claim) => {
					if (claim.phase === "dispatch")
						nested = scope.wit.evaluateBoolean(request);
					return true;
				},
			},
		);
		expect(await scope.wit.evaluateBoolean(request)).toEqual({
			tag: "evaluated",
			val: { value: true },
		});
		expect(await nested).toEqual(denied("capacity-exhausted"));
		const asynchronous = { ...options };
		Reflect.set(asynchronous, "verify", () => Promise.resolve(true));
		const blocked = createBindleFlagScope(
			graph,
			"checkout",
			port(async () => ({ tag: "evaluated", val: { value: true } })),
			asynchronous,
		);
		expect(await blocked.wit.evaluateBoolean(request)).toEqual(
			denied("forbidden"),
		);
		expect(await blocked.wit.evaluateBoolean(request)).toEqual(
			denied("capacity-exhausted"),
		);
	});

	it("retains the captured graph identity after the caller mutates it", async () => {
		const mutable = structuredClone(graph);
		const seen: string[] = [];
		const scope = createBindleFlagScope(
			mutable,
			"checkout",
			port(async () => ({ tag: "evaluated", val: { value: true } })),
			{
				...options,
				verify: (claim) => {
					seen.push(claim.bindleName, claim.applicationName);
					return true;
				},
			},
		);
		mutable.bindleName = "other";
		mutable.applicationName = "other";
		expect(await scope.wit.evaluateBoolean(request)).toEqual({
			tag: "evaluated",
			val: { value: true },
		});
		expect(seen).toEqual(["shop", "web", "shop", "web"]);
	});

	it("holds capacity after timeout until late work settles", async () => {
		let complete: (value: {
			tag: "evaluated";
			val: { value: boolean };
		}) => void = () => {};
		const pending = new Promise<{ tag: "evaluated"; val: { value: boolean } }>(
			(resolve) => {
				complete = resolve;
			},
		);
		let calls = 0;
		const scope = createBindleFlagScope(
			graph,
			"checkout",
			port(() => {
				calls++;
				return pending;
			}),
			{ ...options, timeoutMs: 10 },
		);
		expect(await scope.wit.evaluateBoolean(request)).toEqual(
			denied("unavailable"),
		);
		expect(await scope.wit.evaluateBoolean(request)).toEqual(
			denied("capacity-exhausted"),
		);
		complete({ tag: "evaluated", val: { value: true } });
		await pending;
		await Promise.resolve();
		expect(calls).toBe(1);
		expect(await scope.wit.evaluateBoolean(request)).toEqual({
			tag: "evaluated",
			val: { value: true },
		});
	});

	it("refuses a late result after revocation", async () => {
		let complete: (value: {
			tag: "evaluated";
			val: { value: boolean };
		}) => void = () => {};
		const pending = new Promise<{ tag: "evaluated"; val: { value: boolean } }>(
			(resolve) => {
				complete = resolve;
			},
		);
		const scope = createBindleFlagScope(
			graph,
			"checkout",
			port(() => pending),
			options,
		);
		const result = scope.wit.evaluateBoolean(request);
		scope.revoke();
		complete({ tag: "evaluated", val: { value: true } });
		expect(await result).toEqual(denied("unavailable"));
		expect(await scope.wit.evaluateBoolean(request)).toEqual(
			denied("forbidden"),
		);
	});
});
