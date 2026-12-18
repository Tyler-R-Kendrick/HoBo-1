import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseComparisonRequest } from "@hobo/economics-calculator";
import { compile } from "../dist/compile.js";
import { type Network, parseNetwork, route, simulate } from "../dist/index.js";
import { project } from "../dist/solver.js";
import { verify } from "./certify.mts";
import { micros, verifyPrices } from "./quote.mts";

function mapNonEmpty<A, B>(
	[first, ...rest]: [A, ...A[]],
	convert: (value: A) => B,
): [B, ...B[]] {
	return [convert(first), ...rest.map(convert)];
}
const paths = process.argv.slice(2);
function verifyTrace(snapshots: Network[], dwell: number) {
	const trace = simulate(snapshots, dwell);
	strictEqual(trace.length, snapshots.length);
	let checks = 0;
	for (const [i, s] of snapshots.entries()) {
		const output = trace[i];
		ok(output);
		strictEqual(output.at, s.now);
		const replay = structuredClone(s);
		for (const d of replay.demands) {
			if (d.writer) continue;
			let last: string | undefined;
			let since = 0;
			for (let j = i - 1; j >= 0; j--) {
				const past = snapshots[j]?.demands.find((x) => x.id === d.id);
				if (!past || past.writer) break;
				const step = trace[j];
				ok(step);
				if (step.decision.status !== "optimal") continue;
				const path = step.decision.plan.scenarios[0]?.routes.find(
					(r) => r.demand === d.id,
				)?.path;
				ok(path);
				if (last !== undefined && path !== last) break;
				last = path;
				since = step.at;
			}
			if (last !== undefined && d.paths.some((p) => p.id === last)) {
				d.incumbent = last;
				d.lockedUntil = Math.max(d.lockedUntil ?? 0, since + dwell);
			}
		}
		checks += verify(replay, output.decision);
	}
	return checks;
}

if (paths[0] === "--trace") {
	const [, dwell, ...files] = paths;
	ok(files.length);
	console.log(
		verifyTrace(
			files.map((file) => parseNetwork(JSON.parse(readFileSync(file, "utf8")))),
			Number(dwell),
		),
		"trace obligations",
	);
} else if (paths.length) {
	for (const path of paths)
		console.log(
			path,
			verify(parseNetwork(JSON.parse(readFileSync(path, "utf8")))),
		);
} else {
	strictEqual(micros("0.000300000000000000000000000000000000"), 300n);
	throws(
		() => micros("0.000300000000000000000000000000000001"),
		/fractional micro/,
	);
	const pact = JSON.parse(
		readFileSync(
			new URL("../contracts/pacts/network.pact.json", import.meta.url),
			"utf8",
		),
	);
	const network = parseNetwork(pact.interactions[0].request.body);
	const pricing = parseComparisonRequest({
		at: 100,
		budget: "0.000300000000000000000000000000000000",
		usage: [{ dimension: "tokens", quantity: "1000", unit: "token" }],
		offers: [
			["west", "0.00001"],
			["east", "0.0002"],
		].map(([id, price]) => ({
			id,
			currency: "USD",
			fixed: "0",
			rates: [
				{
					dimension: "tokens",
					unit: "token",
					per: "1000",
					baseline: "0",
					mode: "graduated",
					settlement: "cash",
					adjustments: [],
					bands: [{ from: "0", price, flat: "0" }],
				},
			],
			balances: [],
			bundles: [],
			reserves: [],
			adjustments: [],
		})),
	});
	const quoted = verifyPrices({ network, pricing }, "USD");
	ok(quoted.pricing > 0);
	deepStrictEqual(
		quoted.network.resources.map((r) => [r.id, r.fixedMicros]),
		[
			["east", "200"],
			["west", "10"],
		],
	);
	const decision = route(quoted.network);
	strictEqual(decision.status, "optimal");
	ok(verify(quoted.network, decision) > 0);
	for (const invalid of [
		{ ...pricing, offers: [pricing.offers[0]] },
		{ ...pricing, at: 101 },
		{ ...pricing, budget: "0.000301" },
		{
			...pricing,
			offers: pricing.offers.map((o) => ({ ...o, currency: "EUR" })),
		},
		{
			...pricing,
			offers: pricing.offers.map((o) => ({
				...o,
				id: o.id === "west" ? "other" : o.id,
			})),
		},
	])
		throws(
			() =>
				verifyPrices(
					{ network, pricing: parseComparisonRequest(invalid) },
					"USD",
				),
			{ name: "AssertionError" },
		);
	for (const item of pact.interactions) {
		const input = parseNetwork(item.request.body);
		const base = input.demands[0];
		const events = input.events;
		const variants: Network[] = [
			input,
			{ ...input, budgetMicros: "1" },
			{
				...input,
				objective: "latency",
				events: [{ ...events[0], probabilityBps: 10000, latencyBps: 12000 }],
			},
			{
				...input,
				objective: "risk",
				availabilityBps: 9900,
				events: [
					events[0],
					...events
						.slice(1)
						.map((e) => ({ ...e, required: false, capacityBps: 2000 })),
				],
			},
			{
				...input,
				demands: [
					{
						...base,
						incumbent: "west",
						lockedUntil: 110,
						movementMicros: "20",
					},
					{ ...base, id: "worker", units: 3 },
				],
				resources: mapNonEmpty(input.resources, (r) => ({
					...r,
					queueMsPerUnit: 2,
				})),
			},
			{
				...input,
				demands: [
					{
						...base,
						writer: "db",
						epoch: 1,
						quorum: 2,
						paths: mapNonEmpty(base.paths, (p) => ({
							...p,
							epoch: 2,
							fenced: true,
							lagMs: 50,
							voters: ["east", "west"],
						})),
					},
				],
				events: [
					events[0],
					...events.slice(1).map((e) => ({ ...e, required: false })),
				],
				availabilityBps: 9900,
			},
		];
		const change: Network = {
			...input,
			objective: "latency",
			now: input.now + 1,
		};
		console.log(
			verifyTrace(
				[
					input,
					change,
					{ ...change, now: input.now + 5 },
					{ ...change, now: input.now + 10 },
				],
				10,
			),
			"trace obligations",
		);
		const result = route(input);
		ok(result.status === "optimal");
		throws(() => verify(input, { ...result, frontier: [] }), {
			name: "AssertionError",
		});
		variants.push(
			{ ...input, limit: 1 },
			{ ...input, limit: 1, budgetMicros: "0" },
			{ ...input, now: 1000 },
		);
		const denied = { ...input, budgetMicros: "0" };
		const refused = route(denied);
		ok(
			refused.status === "infeasible" ||
				(refused.status === "unknown" && !("stale" in refused)),
		);
		ok(Array.isArray(refused.rejected) && refused.rejected.length > 1);
		const reversed = refused.rejected.slice().reverse();
		throws(() => verify(denied, { ...refused, rejected: [] }), {
			name: "AssertionError",
		});
		throws(
			() =>
				verify(denied, {
					...refused,
					rejected: reversed,
				}),
			{ name: "AssertionError" },
		);
		const tied: Network = {
			...input,
			demands: [
				{
					...base,
					paths: [...base.paths, { ...base.paths[0], id: "duplicate" }],
				},
			],
		};
		const repeated = route(tied);
		ok(repeated.status === "optimal");
		verify(tied, repeated);
		const alternate = [
			{ slot: "0", digit: base.paths.length },
			...repeated.plan.choices.filter((x) => x.slot !== "0"),
		];
		const later = project(compile(tied), alternate);
		ok(repeated.plan.choices.every((x) => x.slot !== "0"));
		for (const key of [
			"expectedMicros",
			"worstLatencyMs",
			"unavailableBps",
		] as const)
			deepStrictEqual(later[key], repeated.plan[key]);
		throws(
			() => verify(tied, { ...repeated, plan: later, frontier: [later] }),
			{ name: "AssertionError" },
		);
		const padded = structuredClone(result);
		padded.plan.expectedMicros = `0${padded.plan.expectedMicros}`;
		const matching = padded.frontier.find(
			(f) => JSON.stringify(f.choices) === JSON.stringify(padded.plan.choices),
		);
		ok(matching);
		matching.expectedMicros = padded.plan.expectedMicros;
		throws(() => verify(input, padded), { name: "AssertionError" });
		throws(() => verify(input, Object.assign({}, result, { rejected: [] })), {
			name: "AssertionError",
		});
		throws(() => verify(denied, Object.assign({}, refused, { frontier: [] })), {
			name: "AssertionError",
		});
		const damaged = structuredClone(result);
		damaged.frontier[0]?.scenarios[0]?.routes.splice(0);
		throws(() => verify(input, damaged), { name: "AssertionError" });
		console.log(
			variants.reduce((total, v) => total + verify(v), 0),
			"routing obligations and rejected mutations",
		);
	}
}

if (!paths.length) await import("./check-micros.mts");
if (!paths.length) await import("./discovery.mts");
