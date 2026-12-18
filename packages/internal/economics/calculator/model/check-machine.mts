import "./check-book.mts";
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import type {
	CommercialPlan,
	CommercialRequest,
	CommercialRule,
	MarketScenario,
	Posting,
} from "../dist/index.js";
import { optimizeCommercialPlan } from "../dist/index.js";
import { journal } from "../dist/journal.js";

function posting(kind: Posting["kind"], quantity: string): Posting {
	return { kind, account: "pool", value: { quantity } };
}
const actions: [CommercialRule, ...CommercialRule[]] = [
	{ id: "buy", postings: [posting("charge", "3"), posting("credit", "2")] },
	{ id: "bonus", postings: [{ ...posting("credit", "1"), lifetime: 2 }] },
	{ id: "use", postings: [posting("debit", "1")] },
	{
		id: "redeem",
		limit: 1,
		conditions: [{ left: "paid:pool", relation: "ge", right: "3" }],
		postings: [posting("refund", "2")],
	},
	{ id: "return", postings: [posting("refund", "4")] },
	{
		id: "cycle",
		cycleSeconds: 2,
		activeSeconds: 1,
		postings: [posting("set", "total")],
	},
	{ id: "idle", postings: [] },
];
const plan: CommercialPlan = {
	id: "machine",
	decisions: [{ mode: "all", rules: [actions[0]] }],
};
let transitions = 0;
function replay(trace: CommercialRule[]) {
	const book = journal(plan, "USD");
	const tokens: number[] = [];
	const counts = new Map<string, number>();
	let cash = 0;
	let peak = 0;
	let saved: number | undefined;
	for (const [at, action] of trace.entries()) {
		while ((tokens[0] ?? Infinity) <= at) tokens.shift();
		book.begin(at, new Map());
		const allowed =
			action.id === "redeem"
				? cash >= 3 && !counts.has("redeem")
				: action.id !== "cycle" || at % 2 === 0;
		strictEqual(
			book.eligible(action),
			allowed,
			trace.map((a) => a.id).join(","),
		);
		if (allowed) {
			const before = book.finish();
			const succeeds = action.id !== "use" || tokens.length > 0;
			strictEqual(book.execute(action), succeeds);
			if (!succeeds) {
				deepStrictEqual(book.finish(), before);
				return false;
			}
			counts.set(action.id, (counts.get(action.id) ?? 0) + 1);
			switch (action.id) {
				case "buy":
					cash += 3;
					tokens.push(Infinity, Infinity);
					break;
				case "bonus":
					tokens.push(at + 2);
					tokens.sort((a, b) => a - b);
					break;
				case "use":
					tokens.shift();
					break;
				case "redeem":
					cash -= 2;
					break;
				case "return":
					cash -= 4;
					break;
				case "cycle":
					saved = cash;
					break;
			}
		}
		strictEqual(book.close(), true);
		peak = Math.max(peak, cash);
	}
	const result = book.finish();
	strictEqual(result.cash, String(cash));
	strictEqual(result.exposure, String(peak));
	strictEqual(result.remaining.pool ?? "0", String(tokens.length));
	strictEqual(result.variables.pool, saved?.toString());
	deepStrictEqual(
		result.counts,
		Object.fromEntries(Array.from(counts, ([id, n]) => [id, String(n)])),
	);
	return true;
}
function explore(prefix: CommercialRule[]) {
	if (prefix.length === 5) return;
	for (const action of actions) {
		const next = [...prefix, action];
		transitions++;
		if (replay(next)) explore(next);
	}
}
explore([]);
const rollback = journal(plan, "USD");
rollback.begin(0, new Map());
strictEqual(rollback.execute(actions[0]), true);
const checkpoint = rollback.finish();
const rejected: CommercialRule = {
	id: "bundle",
	postings: [
		posting("set", "11"),
		posting("charge", "5"),
		posting("credit", "1"),
		posting("debit", "4"),
	],
};
strictEqual(rollback.execute(rejected), false);
deepStrictEqual(rollback.finish(), checkpoint);
strictEqual(
	rollback.execute({ id: "recover", postings: [posting("debit", "2")] }),
	true,
);
console.log(
	transitions,
	"compiled journal transitions checked through depth five",
);

const objectives = [
	"expected",
	"worst",
	"percentile",
	"tail",
	"breach",
	"unit",
] as const;
function route(id: string): CommercialPlan {
	return {
		id,
		decisions: [
			{
				mode: "one",
				rules: [
					{
						id,
						postings: [
							posting("charge", `meter:${id}`),
							{
								kind: "set",
								account: "done",
								value: { quantity: `meter:${id}-done` },
							},
						],
					},
				],
			},
		],
	};
}
const profiles = [
	[1, 2, 7],
	[3, 3, 3],
	[2, 4, 5],
	[0, 4, 8],
	[7, 1, 1],
	[3, 6, 2],
];
let comparisons = 0;
for (const left of profiles)
	for (const right of profiles) {
		const prices = [left, right];
		const weights = [2, 3, 5];
		const scenarios = weights.map<MarketScenario>((weight, i) => ({
			id: String(i),
			probabilityBps: weight * 1000,
			frames: [
				{
					at: 0,
					samples: prices.flatMap((row, j) => [
						{ name: String(j), value: String(row[i]) },
						{ name: `${j}-done`, value: String(1 + i + j) },
					]),
				},
			],
		}));
		const first = scenarios[0];
		if (!first) throw new Error("missing scenario");
		const request: CommercialRequest = {
			currency: "USD",
			objective: "expected",
			budget: "3",
			breachBps: 10000,
			confidenceBps: 6000,
			outcome: "var:done",
			limit: 2,
			measurements: ["0", "1", "0-done", "1-done"].map((id) => ({
				id,
				source: id,
				aggregation: "latest",
			})),
			plans: [route("0"), route("1")],
			scenarios: [first, ...scenarios.slice(1)],
		};
		const scores = prices.map((row, j) => {
			const expand = (f: (n: number, i: number) => number) =>
				row.flatMap((n, i) =>
					Array.from({ length: weights[i] ?? 0 }, () => f(n, i)),
				);
			const events = expand((n) => n).sort((a, b) => a - b);
			const sum = (items: number[]) => items.reduce((a, b) => a + b, 0);
			return {
				expected: sum(events),
				worst: Math.max(...events),
				tail: sum(events.slice(-4)),
				percentile: events[5] ?? 0,
				breach: events.filter((n) => n > 3).length,
				unit: sum(events) / sum(expand((_, i) => 1 + i + j)),
			};
		});
		const [a, b] = scores;
		if (!a || !b) throw new Error("missing oracle");
		for (const objective of objectives) {
			const result = optimizeCommercialPlan({ ...request, objective });
			if (result.status !== "optimal") throw new Error(result.status);
			strictEqual(result.choice.plan, a[objective] <= b[objective] ? "0" : "1");
			comparisons++;
		}
	}
console.log(
	comparisons,
	"three-scenario policy rankings checked across all objectives",
);
