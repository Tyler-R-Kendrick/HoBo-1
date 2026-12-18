import "./frontier-pair.mts";
import "./choice-isolation.mts";
import "./division-domain.mts";
import "./rejection-phase.mts";
import "./check-precision.mts";
import "./check-distribution.mts";
import { deepStrictEqual, equal, ok, throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	type CommercialRequest,
	type CommercialRule,
	type MarketFrame,
	type MarketScenario,
	type Measurement,
	optimizeCommercialPlan,
	parseCommercialRequest,
} from "../dist/index.js";
import { observations } from "../dist/measurement.js";
import { certifyAdmission } from "./commercial-admission.mts";
import { certifyMeters, scenario, verifyRank } from "./scenario.mts";
import { problem } from "./terms.mts";
import { certifyCommercial, verifyCommercial } from "./verify-commercial.mts";

function choice(input: CommercialRequest) {
	const result = optimizeCommercialPlan(input);
	if (result.status !== "optimal") throw new Error(result.status);
	return result.choice;
}
function example(name: string) {
	const pact = JSON.parse(
		readFileSync(
			new URL(`../contracts/pacts/${name}.pact.json`, import.meta.url),
			"utf8",
		),
	).interactions[0];
	const request = parseCommercialRequest(pact.request.body);
	const result = choice(request);
	equal(result.plan, pact.response.body.choice.plan);
	deepStrictEqual(
		JSON.parse(JSON.stringify(result.risk)),
		pact.response.body.choice.risk,
	);
	return request;
}
const market = example("market");
const wallet = example("wallet");
const commitment = example("commitment");
const paid = choice(market);
equal(paid.risk.expected, "6.6");
equal(paid.risk.breachBps, 2500);
equal(paid.outcomes[0]?.cash, "5.5");
equal(paid.outcomes[1]?.cash, "9.9");
ok(Array.isArray(paid.outcomes[0]?.entries));
equal(paid.outcomes[0]?.entries.find((e) => e.rule === "welcome")?.at, 43200);
equal(choice(wallet).risk.expected, "21");
deepStrictEqual(choice(wallet).outcomes[0]?.remaining, {
	shared: "4",
	gems: "1",
	stamp: "0",
});
const committed = choice(commitment).outcomes[0];
ok(Array.isArray(committed?.entries));
equal(committed?.entries.find((e) => e.rule === "network")?.amount, "0.5");
equal(choice(commitment).risk.expected, "25");
equal(optimizeCommercialPlan({ ...market, breachBps: 0 }).status, "infeasible");
equal(optimizeCommercialPlan({ ...market, limit: 1 }).status, "incomplete");
throws(
	() => choice({ ...market, scenarios: [market.scenarios[0]] }),
	/probabilities/,
);
const prices: Measurement = {
	id: "spot",
	source: "spot",
	aggregation: "latest",
};
function offer(id: string, price: string): CommercialRule {
	return {
		id,
		postings: [{ kind: "charge", account: "gpu", value: { quantity: price } }],
	};
}
function sample(price: number): MarketFrame {
	return { at: 1, samples: [{ name: "spot", value: String(price) }] };
}
function path(
	price: number,
	p: number,
	id: string,
	visible: boolean,
): MarketScenario {
	return {
		id,
		probabilityBps: p,
		frames: [visible ? { ...sample(price), signal: id } : sample(price)],
	};
}
let cases = 0;
for (let a = 0; a <= 4; a++)
	for (let b = a; b <= 6; b++)
		for (let bid = 1; bid <= 5; bid++)
			for (const p of [1000, 2500, 5000, 8000])
				for (const visible of [false, true]) {
					const request: CommercialRequest = {
						currency: "USD",
						objective: "expected",
						measurements: [prices],
						limit: 8,
						scenarios: [
							path(a, 10000 - p, "low", visible),
							path(b, p, "high", visible),
						],
						plans: [
							{
								id: "market",
								decisions: [
									{
										mode: "one",
										rules: [
											offer("spot", "meter:spot"),
											offer("fixed", String(bid)),
										],
									},
								],
							},
						],
						confidenceBps: 7500,
						budget: "2",
						breachBps: 10000,
					};
					const mean = (a * (10000 - p) + b * p) / 10000;
					const fixed = !visible && mean > bid;
					const low = visible ? Math.min(a, bid) : fixed ? bid : a;
					const high = visible ? Math.min(b, bid) : fixed ? bid : b;
					const { risk } = choice(request);
					equal(risk.expected, String((low * (10000 - p) + high * p) / 10000));
					equal(risk.worst, String(high));
					equal(risk.percentile, String(p > 2500 ? high : low));
					equal(
						risk.tail,
						String(
							(high * Math.min(p, 2500) + low * Math.max(0, 2500 - p)) / 2500,
						),
					);
					equal(risk.breachBps, (high > 2 ? p : 0) + (low > 2 ? 10000 - p : 0));
					cases++;
				}
const pricesByHour = Array.from({ length: 168 }, (_, i) => i % 7);
const timeline: CommercialRequest = {
	currency: "USD",
	objective: "expected",
	limit: 1,
	measurements: [prices],
	scenarios: [
		{
			id: "week",
			probabilityBps: 10000,
			frames: [
				{ ...sample(0), at: 0 },
				...pricesByHour
					.slice(1)
					.map((p, i) => ({ ...sample(p), at: (i + 1) * 3600 })),
			],
		},
	],
	plans: [
		{
			id: "compute",
			decisions: [
				{
					mode: "one",
					rules: [
						offer("spot", "meter:spot"),
						offer("fixed", "3"),
						{
							...offer("night", "1"),
							cycleSeconds: 86400,
							activeSeconds: 21600,
						},
					],
				},
			],
		},
	],
};
equal(
	choice(timeline).risk.expected,
	String(
		pricesByHour.reduce(
			(sum, p, i) => sum + Math.min(p, i % 24 < 6 ? 1 : 3),
			0,
		),
	),
);
for (let n = 1; n <= 8; n++)
	for (let span = 1; span <= n; span++) {
		const frames: MarketScenario["frames"] = [{ at: 0 }];
		for (let i = 1; i <= n; i++)
			frames.push({
				at: i,
				samples: [
					{ name: "x", value: String(i), multiplier: "2", key: String(i % 3) },
				],
			});
		for (const [aggregation, expected] of [
			["peak", 2 * n],
			["unique", Math.min(span, 3)],
			["count", span],
			["sum", span * (2 * n - span + 1)],
		] as const) {
			const request: CommercialRequest = {
				currency: "USD",
				objective: "expected",
				limit: 1,
				measurements: [{ id: "x", source: "x", aggregation, seconds: span }],
				scenarios: [{ id: "sample", probabilityBps: 10000, frames }],
				plans: [
					{
						id: "usage",
						decisions: [
							{
								mode: "all",
								rules: [{ ...offer("bill", "meter:x"), starts: n }],
							},
						],
					},
				],
			};
			equal(choice(request).risk.expected, String(expected));
			cases++;
		}
	}
for (let threshold = 1; threshold <= 12; threshold++) {
	const history: CommercialRequest = {
		currency: "USD",
		objective: "expected",
		limit: 8,
		scenarios: [
			{ id: "usage", probabilityBps: 10000, frames: [{ at: 0 }, { at: 1 }] },
		],
		plans: [
			{
				id: "contract",
				decisions: [
					{
						mode: "one",
						rules: [
							{ ...offer("low", "0"), expires: 1 },
							{ ...offer("high", String(threshold)), expires: 1 },
							{ ...offer("regular", "13"), starts: 1 },
							{
								...offer("member", "0"),
								starts: 1,
								conditions: [
									{ left: "total", relation: "ge", right: String(threshold) },
								],
							},
						],
					},
				],
			},
		],
	};
	equal(choice(history).risk.expected, String(threshold));
	cases++;
}
const oneFrame: CommercialRequest = {
	currency: "USD",
	limit: 10,
	objective: "unit",
	outcome: "1000000000000",
	scenarios: [{ id: "delivery", probabilityBps: 10000, frames: [{ at: 0 }] }],
	plans: [
		{
			id: "higher",
			decisions: [{ mode: "one", rules: [offer("expensive", "1.0000001")] }],
		},
		{ id: "lower", decisions: [{ mode: "one", rules: [offer("cheap", "1")] }] },
	],
};
const lower = oneFrame.plans[1];
if (!lower) throw new Error("missing comparison");
const reversed: CommercialRequest["plans"] = [lower, oneFrame.plans[0]];
for (const plans of [oneFrame.plans, reversed]) {
	const result = optimizeCommercialPlan({ ...oneFrame, plans });
	if (result.status !== "optimal") throw new Error(result.status);
	equal(result.choice.plan, "lower");
	deepStrictEqual(
		result.frontier.map((x) => x.plan),
		["lower"],
	);
}
const volume: CommercialRequest = {
	currency: "USD",
	limit: 2,
	objective: "expected",
	budget: "90",
	scenarios: [
		{ id: "hours", probabilityBps: 10000, frames: [{ at: 0 }, { at: 1 }] },
	],
	plans: [
		{
			id: "gpu",
			tariffs: [
				{
					dimension: "gpu",
					unit: "hour",
					mode: "volume",
					baseline: "9",
					per: "1",
					bands: [
						{ from: "0", price: "10", flat: "0" },
						{ from: "10", price: "8", flat: "0" },
					],
					settlement: "cash",
				},
			],
			decisions: [
				{
					mode: "one",
					rules: [
						{ ...offer("previous", "90"), expires: 1 },
						{
							id: "volume",
							starts: 1,
							postings: [
								{
									kind: "charge",
									account: "gpu",
									value: { quantity: "1", tariff: "gpu" },
								},
							],
						},
					],
				},
			],
		},
	],
};
const corrected = choice(volume).outcomes[0];
equal(corrected?.cash, "80");
equal(corrected?.exposure, "90");
ok(Array.isArray(corrected?.entries));
equal(corrected?.entries[1]?.kind, "refund");
equal(corrected?.entries[1]?.converted, "-10");
const [charge, refund] = corrected.entries;
ok(charge && refund);
const ledger = problem();
const reference = scenario(
	ledger,
	volume,
	volume.plans[0],
	volume.scenarios[0],
	undefined,
);
for (const [label, rows, answer] of [
	["original", [charge, refund], "sat"],
	["short", [charge], "unsat"],
	["reordered", [refund, charge], "unsat"],
	["corrupt", [charge, { ...refund, converted: "-11" }], "unsat"],
	["extra", [charge, refund, charge], "unsat"],
] as const) {
	const leaf = rows.map((value) => ({ value }));
	for (const entries of [
		[...rows],
		{ blocks: leaf },
		{
			blocks:
				leaf.length === 2 && leaf[0] && leaf[1]
					? [{ left: leaf[0], right: leaf[1] }]
					: leaf,
		},
	]) {
		ledger.check(label, reference.witness({ ...corrected, entries }), answer);
	}
}
equal(ledger.prove(), 15);
equal(optimizeCommercialPlan({ ...volume, budget: "89" }).status, "infeasible");
console.log(
	cases,
	"compiled market, information, risk and measurement refinements passed",
);
await import("./check-machine.mts");

let obligations = 0;
const clipped = { ...market, limit: 1 };
const incomplete = optimizeCommercialPlan(clipped);
if (incomplete.status !== "incomplete") throw new Error(incomplete.status);
obligations += verifyCommercial(clipped, incomplete);
throws(
	() => verifyCommercial(clipped, { ...incomplete, status: "infeasible" }),
	/completion status/,
);
throws(
	() => verifyCommercial(clipped, { ...incomplete, visits: 0 }),
	/declared bounds/,
);
throws(() =>
	verifyCommercial(clipped, Object.assign({}, incomplete, { partial: true })),
);
const exactLimit = { ...market, limit: optimizeCommercialPlan(market).visits };
obligations += verifyCommercial(exactLimit);
throws(
	() =>
		verifyCommercial(exactLimit, {
			status: "incomplete",
			visits: exactLimit.limit,
		}),
	/completion status/,
);

for (const unreachable of ["1invalid", "00", "1.", "9".repeat(61), "var:"]) {
	obligations += verifyCommercial({
		currency: "USD",
		objective: "expected",
		limit: 4,
		scenarios: [path(1, 10000, "base", false)],
		plans: [
			{
				id: "keys",
				decisions: [
					{
						mode: "all",
						rules: [
							{
								id: "write",
								postings: [
									{
										kind: "set",
										account: "gpu::west:",
										value: { quantity: "1" },
									},
								],
							},
							offer("read", "var:gpu::west:"),
							{
								...offer("skip", unreachable),
								conditions: [{ left: "0", relation: "gt", right: "1" }],
							},
						],
					},
				],
			},
		],
	});
}

for (const mode of ["one", "optional"] as const) {
	const request: CommercialRequest = {
		currency: "USD",
		objective: "expected",
		limit: 8,
		scenarios: [path(1, 10000, "base", false)],
		plans: [
			{
				id: "promo",
				decisions: [
					{
						mode,
						rules: [
							offer("paid", "1"),
							{
								...offer("other", "2"),
								conditions: [
									{ left: "count:paid", relation: "gt", right: "0" },
									{ left: "var:unavailable", relation: "eq", right: "1" },
								],
							},
						],
					},
					{
						mode: "all",
						rules: [
							{
								...offer("fallback", "3"),
								conditions: [
									{ left: "count:paid", relation: "eq", right: "0" },
								],
							},
						],
					},
				],
			},
		],
	};
	equal(choice(request).risk.expected, "1");
	obligations += verifyCommercial(request);
}

for (const input of [oneFrame, volume, { ...volume, budget: "89" }]) {
	obligations += verifyCommercial(input);
}
for (const objective of [
	"expected",
	"percentile",
	"worst",
	"tail",
	"breach",
	"unit",
] as const) {
	for (const visible of [true, false]) {
		obligations += verifyCommercial({
			currency: "USD",
			limit: 8,
			objective,
			outcome: "1",
			budget: "2",
			breachBps: 10000,
			confidenceBps: 7500,
			scenarios: [
				path(1, 7500, "low", visible),
				path(6, 2500, "high", visible),
			],
			measurements: [prices],
			plans: [
				{
					id: "market",
					decisions: [
						{
							mode: "one",
							rules: [offer("spot", "meter:spot"), offer("fixed", "3")],
						},
					],
				},
			],
		});
	}
}
for (const objective of [
	"expected",
	"worst",
	"percentile",
	"tail",
	"breach",
	"unit",
] as const) {
	const tied: CommercialRequest = {
		budget: "2",
		...oneFrame,
		objective,
		plans: [lower, { ...lower, id: "second" }],
	};
	const result = optimizeCommercialPlan(tied);
	if (result.status !== "optimal") throw new Error(result.status);
	const other = result.comparisons[1];
	if (!other || "status" in other) throw new Error("missing tied plan");
	obligations += verifyCommercial(tied, result);
	throws(
		() => verifyCommercial(tied, { ...result, choice: other }),
		/earlier plan ties/,
	);
}
function tiedPolicies(first: string, last: string): CommercialRequest {
	return {
		...oneFrame,
		plans: [
			{
				id: "tied",
				decisions: [
					{ mode: "one", rules: [offer(first, "1"), offer(last, "1")] },
				],
			},
		],
	};
}
const firstReceipt = tiedPolicies("first", "last");
const lastReceipt = optimizeCommercialPlan(tiedPolicies("last", "first"));
if (lastReceipt.status !== "optimal") throw new Error(lastReceipt.status);
throws(
	() => verifyCommercial(firstReceipt, lastReceipt),
	/wrong first optimal visit/,
);
const altered = optimizeCommercialPlan(oneFrame);
if (altered.status !== "optimal") throw new Error(altered.status);
const expensive = altered.comparisons[0];
if (!expensive || "status" in expensive) throw new Error("missing policy");
throws(
	() => verifyCommercial(oneFrame, { ...altered, choice: expensive }),
	/strictly better policy/,
);
throws(
	() => verifyCommercial(oneFrame, { ...altered, frontier: [] }),
	/unrepresented policy/,
);
throws(
	() =>
		verifyCommercial(oneFrame, {
			...altered,
			frontier: [altered.choice, altered.choice],
		}),
	/duplicate or dominated vector/,
);
ok(Array.isArray(altered.choice.outcomes[0]?.entries));
altered.choice.outcomes[0]?.entries.splice(0, 1);
throws(() => verifyCommercial(oneFrame, altered), /ledger and risk witness/);
console.log(
	obligations,
	"commercial manifest obligations and rejected mutations",
);
await import("./check-manifests.mts");

for (const [factor, repeat] of [
	[`1${"0".repeat(59)}`, 16],
	[`0.${"0".repeat(35)}1`, 13],
] as const) {
	for (const active of [true, false]) {
		const request = parseCommercialRequest({
			currency: "USD",
			objective: "expected",
			limit: 1,
			scenarios: [{ id: "one", probabilityBps: 10000, frames: [{ at: 0 }] }],
			plans: [
				{
					id: "product",
					decisions: [
						{
							mode: "all",
							rules: [
								{
									id: "seed",
									postings: [
										{
											kind: "set",
											account: "power",
											value: { quantity: factor },
										},
									],
								},
								{
									id: "grow",
									repeat,
									postings: [
										{
											kind: "set",
											account: "power",
											value: { quantity: "var:power", price: factor },
										},
									],
								},
								{
									id: "divide",
									conditions: [
										{ left: "1", relation: "eq", right: active ? "1" : "0" },
									],
									postings: [
										{
											kind: "charge",
											account: "net",
											value: {
												quantity: "var:power",
												price: factor,
												per: factor,
											},
										},
									],
								},
							],
						},
					],
				},
			],
		});
		const proof = problem();
		scenario(
			proof,
			request,
			request.plans[0],
			request.scenarios[0],
			certifyMeters(request).readings.get(request.scenarios[0]),
		);
		proof.check(
			"price multiplication precedes division",
			"true",
			active ? "unsat" : "sat",
		);
		equal(proof.prove(), 1);
		if (active)
			throws(
				() => optimizeCommercialPlan(request),
				/commercial arithmetic precision exceeded/,
			);
		else equal(optimizeCommercialPlan(request).status, "optimal");
	}
}

for (const [request, reason, detail] of [
	[
		{ ...market, plans: [market.plans[0], market.plans[0]], objective: "unit" },
		"duplicate commercial identifier",
	],
	[
		{ ...market, scenarios: [{ ...market.scenarios[0], probabilityBps: 1 }] },
		"scenario probabilities must sum to 10000",
	],
	[
		{
			...market,
			measurements: [{ id: "sample", source: "absent", aggregation: "latest" }],
		},
		"missing market observation",
		"absent",
	],
] as const) {
	const r = parseCommercialRequest(request);
	const result = certifyCommercial(r);
	const expected = { status: "rejected", reason, visits: 0 };
	deepStrictEqual(result.report, detail ? { ...expected, detail } : expected);
	if (detail)
		throws(
			() => certifyAdmission(r, reason, "other"),
			/first commercial rejection/,
		);
}

for (const mode of ["one", "optional"] as const) {
	const request = parseCommercialRequest({
		currency: "USD",
		objective: "expected",
		limit: 3,
		scenarios: [
			{
				id: "one",
				probabilityBps: 10000,
				frames: [{ at: 0, samples: [{ name: "hits", value: "1" }] }],
			},
		],
		plans: [
			{
				id: "tier",
				decisions: [
					{ mode, rules: [offer("good", "1"), offer("bad", "meter:unknown")] },
				],
			},
		],
	});
	const expected = mode === "optional" ? 3 : 1;
	const { report } = certifyCommercial(request);
	deepStrictEqual(report, {
		status: "rejected",
		reason: "unknown value",
		detail: "unknown",
		visits: expected,
	});
	if (expected > 1)
		equal(
			certifyCommercial({ ...request, limit: expected - 1 }).report.status,
			"incomplete",
		);
	for (const multiple of ["0", "0.00"]) {
		const failure = certifyCommercial({
			...request,
			measurements: [
				{ id: "test", aggregation: "count", source: "hits", multiple },
			],
		});
		deepStrictEqual(failure.report, {
			status: "rejected",
			reason: "invalid rounding multiple",
			visits: 0,
		});
	}
}
for (const source of ["x", "unobserved"]) {
	const request = parseCommercialRequest({
		currency: "USD",
		objective: "expected",
		limit: 2,
		scenarios: [
			{
				id: "one",
				probabilityBps: 10000,
				frames: [{ at: 0, samples: [{ name: "x", value: "1" }] }],
			},
		],
		measurements: [{ id: "t", source, aggregation: "sum", multiple: "0.0" }],
		plans: [
			{
				id: "p",
				decisions: [
					{
						mode: "optional",
						rules: [
							{
								id: "r",
								postings: [
									{
										kind: "charge",
										account: "a",
										value: { quantity: "1", multiple: "0.00" },
									},
								],
							},
						],
					},
				],
			},
		],
	});
	deepStrictEqual(certifyCommercial(request).report, {
		status: "rejected",
		reason: "invalid rounding multiple",
		visits: source === "x" ? 0 : 2,
	});
}

for (const [rank, index] of [
	[1, 1],
	[2, 2],
	[3, 0],
] as const) {
	for (const candidate of [0, 1, 2]) {
		const p = problem();
		verifyRank(p, ["4.0", "3.0", "3.0"], rank, candidate);
		if (candidate === index) equal(p.prove(), 1);
		else throws(() => p.prove(), /percentile sample rank/);
	}
}
for (const percentileBps of [1, 5000, 10000]) {
	const request: CommercialRequest = {
		currency: "USD",
		objective: "expected",
		limit: 1,
		measurements: [
			{
				...prices,
				aggregation: "percentile",
				percentileBps,
				multiple: "2",
				rounding: "ceil",
			},
		],
		plans: [
			{
				id: "meter",
				decisions: [{ mode: "one", rules: [offer("billed", "meter:spot")] }],
			},
		],
		scenarios: [
			{
				id: "sample",
				probabilityBps: 10000,
				frames: [
					{
						at: 1,
						samples: [
							{ name: "spot", value: "1", multiplier: "5" },
							{ name: "spot", value: "4" },
							{ name: "spot", value: "3" },
						],
					},
				],
			},
		],
	};
	throws(
		() =>
			certifyMeters(request, (market, meters) => {
				const frames = observations(market, meters);
				frames[0]?.measured.set("spot", { coefficient: 0n, scale: 0 });
				return frames;
			}),
		/compiled meter mismatch/,
	);
	equal(choice(request).outcomes[0]?.cash, percentileBps === 10000 ? "6" : "4");
	verifyCommercial(request);
}
