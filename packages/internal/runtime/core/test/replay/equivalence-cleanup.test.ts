import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { expect, it } from "vitest";
import { assertReplayEqualsLive } from "../../src/replay/equivalence.js";

const TS_SOURCE_LOADER = createRequire(import.meta.url).resolve(
	"@hobo/testing-contract-harness/ts-source-loader",
);

const event = {
	id: "one",
	streamId: "stream",
	seq: 1,
	type: "value",
	data: null,
};

it("refuses accessor-based intrinsics without invoking them", () => {
	const clock = Object.getOwnPropertyDescriptor(Date, "now");
	if (!clock) throw new Error("missing standard intrinsic");
	let reads = 0;
	try {
		Object.defineProperty(Date, "now", {
			configurable: true,
			get() {
				reads++;
				return clock.value;
			},
		});
		expect(() =>
			assertReplayEqualsLive({
				events: [],
				initialState: null,
				fold: () => null,
			}),
		).toThrow("ordinary clock and random intrinsics");
		expect(reads).toBe(0);
	} finally {
		Object.defineProperty(Date, "now", clock);
	}
});

it("restores the clock if installing the random override fails", () => {
	const clock = Object.getOwnPropertyDescriptor(Date, "now");
	const random = Object.getOwnPropertyDescriptor(Math, "random");
	if (!clock || !random) throw new Error("missing standard intrinsic");
	try {
		Object.defineProperty(Math, "random", { ...random, writable: false });
		expect(() =>
			assertReplayEqualsLive({
				events: [],
				initialState: null,
				fold: () => null,
			}),
		).toThrow();
		expect(Object.getOwnPropertyDescriptor(Date, "now")).toEqual(clock);
	} finally {
		Object.defineProperty(Date, "now", clock);
		Object.defineProperty(Math, "random", random);
	}
});

it("restores intrinsic descriptors when a throwing fold changes their attributes", () => {
	const clock = Object.getOwnPropertyDescriptor(Date, "now");
	const random = Object.getOwnPropertyDescriptor(Math, "random");
	if (!clock || !random) throw new Error("missing standard intrinsic");
	try {
		expect(() =>
			assertReplayEqualsLive({
				events: [event],
				initialState: null,
				fold: () => {
					Object.defineProperty(Date, "now", {
						value: () => 1,
						writable: false,
						configurable: true,
					});
					Object.defineProperty(Math, "random", {
						value: () => 1,
						writable: false,
						configurable: true,
					});
					throw new Error("fold failed");
				},
			}),
		).toThrow("fold failed");
		expect(Object.getOwnPropertyDescriptor(Date, "now")).toEqual(clock);
		expect(Object.getOwnPropertyDescriptor(Math, "random")).toEqual(random);
	} finally {
		Object.defineProperty(Date, "now", clock);
		Object.defineProperty(Math, "random", random);
	}
});

it("restores both intrinsics across generated setup and callback failures", () => {
	fc.assert(
		fc.property(
			fc.boolean(),
			fc.boolean(),
			fc.boolean(),
			(setupFails, alterClock, alterRandom) => {
				const clock = Object.getOwnPropertyDescriptor(Date, "now");
				const random = Object.getOwnPropertyDescriptor(Math, "random");
				if (!clock || !random) throw new Error("missing standard intrinsic");
				try {
					if (setupFails)
						Object.defineProperty(Math, "random", {
							...random,
							writable: false,
						});
					const expectedRandom = Object.getOwnPropertyDescriptor(
						Math,
						"random",
					);
					expect(() =>
						assertReplayEqualsLive({
							events: [event],
							initialState: null,
							fold: () => {
								if (alterClock)
									Object.defineProperty(Date, "now", {
										value: () => 1,
										writable: false,
										configurable: true,
									});
								if (alterRandom)
									Object.defineProperty(Math, "random", {
										value: () => 1,
										writable: false,
										configurable: true,
									});
								throw new Error("generated fold failure");
							},
						}),
					).toThrow();
					expect(Object.getOwnPropertyDescriptor(Date, "now")).toEqual(clock);
					expect(Object.getOwnPropertyDescriptor(Math, "random")).toEqual(
						expectedRandom,
					);
				} finally {
					Object.defineProperty(Date, "now", clock);
					Object.defineProperty(Math, "random", random);
				}
			},
		),
		{ seed: 614609, numRuns: 80 },
	);
});

it("still restores the clock if restoring random fails", () => {
	const helper = fileURLToPath(
		new URL("./helpers/equivalence-unrestorable.ts", import.meta.url),
	);
	const child = spawnSync(
		process.execPath,
		["--experimental-transform-types", "--import", TS_SOURCE_LOADER, helper],
		{
			encoding: "utf8",
		},
	);
	expect(child.status, child.stderr).toBe(0);
});
