import { ok, throws } from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import {
	compareProviders,
	parseCommercialRequest,
	parseComparisonRequest,
} from "../dist/index.js";
import { problem, tariffDomain } from "./terms.mts";
import { verifyCommercial } from "./verify-commercial.mts";
import { certifyComparison, verifyComparison } from "./verify-comparison.mts";

const dir = new URL("../contracts/pacts/", import.meta.url);
let count = 0;
for (const file of readdirSync(dir).filter((f) => f.endsWith(".pact.json"))) {
	const pact = JSON.parse(readFileSync(new URL(file, dir), "utf8"));
	for (const { request } of pact.interactions) {
		if (request.path === "/optimize") {
			count += verifyCommercial(parseCommercialRequest(request.body));
			continue;
		}
		if (request.path !== "/estimate")
			throw new Error("unknown pricing endpoint");
		const r = parseComparisonRequest(request.body);
		count += verifyComparison(r);
		const altered = compareProviders(r);
		const estimate = altered.find((o) => o.status === "estimated");
		if (estimate) {
			estimate.lines.splice(0, 1);
			throws(() => verifyComparison(r, altered));
		}
	}
}
const baseline = parseComparisonRequest(
	JSON.parse(readFileSync(new URL("compare.pact.json", dir), "utf8"))
		.interactions[0].request.body,
);
const prepaid = baseline.offers.find((o) => o.id === "prepaid");
ok(prepaid);
for (const [split, limit, expected] of [
	[false, 50000, "insufficient-credits"],
	[false, 50001, "incomplete"],
	[true, 33332, "insufficient-credits"],
	[true, 33333, "incomplete"],
] as const) {
	const bundle = (id: string, limit: number) => ({
		id,
		limit,
		purchased: 0,
		price: "1",
		stages: [
			{ after: 0, discountBps: 0, rewards: [{ asset: "extra", amount: "1" }] },
		] as const,
	});
	const request = parseComparisonRequest({
		...baseline,
		usage: [{ dimension: "llm.input", unit: "token", quantity: "1000000" }],
		offers: [
			{
				...prepaid,
				reserves: [{ asset: "extra", amount: "1" }],
				bundles: split
					? [bundle("first", 1), bundle("second", limit)]
					: [bundle("single", limit)],
			},
		],
	});
	const report = compareProviders(request);
	ok(report[0]?.status === expected);
	count += verifyComparison(request, report);
}
for (const unit of ["MTok", "unknown"]) {
	for (const at of [99, 100, 101]) {
		const adjustment = {
			dimension: "llm.input",
			threshold: "1",
			starts: 100,
			expires: 101,
			factor: "0.75",
			deduction: "1",
			minimum: "0",
			maximum: "3",
		};
		count += verifyComparison({
			...baseline,
			at,
			usage: [{ unit, dimension: "llm.input", quantity: "1" }],
			offers: [
				{
					...prepaid,
					adjustments: [adjustment],
					reserves: [{ asset: "credits", amount: "100", expires: 100 }],
				},
			],
		});
	}
}
const reversal: (typeof prepaid.rates)[number] = {
	...prepaid.rates[0],
	mode: "volume" as const,
	baseline: "1",
	per: "1",
	bands: [
		{ from: "0", price: "10", flat: "0" },
		{ from: "2", price: "1", flat: "0" },
	],
};
count += verifyComparison({
	...baseline,
	usage: [{ unit: "token", dimension: "llm.input", quantity: "1" }],
	offers: [{ ...prepaid, rates: [reversal] }],
});
const mixed = {
	...baseline,
	offers: [{ ...prepaid, rates: [reversal] }],
	usage: [
		{ unit: reversal.unit, dimension: reversal.dimension, quantity: "1" },
		{ unit: "unknown", dimension: "missing", quantity: "2" },
	],
};
const unpriced = verifyComparison(parseComparisonRequest(mixed));
ok(unpriced > 0);
count += unpriced;
for (const [mode, per, unit, accepted] of [
	["volume", "3", "1", false],
	["volume", "3", "3", true],
	["graduated", "0", "1", false],
	["package", "3", "1", true],
] as const) {
	const rate = {
		...reversal,
		mode,
		per,
		bands: [{ from: "0", price: unit, flat: "0" }],
	} satisfies (typeof prepaid.rates)[number];
	const proof = problem();
	proof.check(
		"unit price admission",
		tariffDomain(rate),
		accepted ? "sat" : "unsat",
	);
	count += proof.prove();
	const candidate = parseComparisonRequest({
		...mixed,
		offers: [{ ...prepaid, rates: [rate] }],
	});
	if (accepted) count += verifyComparison(candidate);
	else {
		throws(() => compareProviders(candidate), RangeError);
		const certificate = certifyComparison(candidate);
		ok(
			"rejection" in certificate &&
				certificate.rejection.offerId === prepaid.id,
		);
		count += certificate.checks;
	}
}

for (const [asset, reason] of [
	["cash", "cash cannot be issued as a grant"],
	["tokens", "empty pricing window"],
] as const) {
	const bad = {
		...prepaid,
		id: "bad",
		balances: [{ asset, amount: "1", starts: 1, expires: 1 }],
	};
	const ignored = {
		...bad,
		id: "ignored",
		rates: [{ ...reversal, dimension: "not-queried" }],
	};
	const r = parseComparisonRequest({
		...baseline,
		usage: [
			{
				dimension: prepaid.rates[0].dimension,
				unit: prepaid.rates[0].unit,
				quantity: "1",
			},
		],
		offers: [ignored, prepaid, bad, { ...bad, id: "later" }],
	});
	const cert = certifyComparison(r);
	ok(
		"rejection" in cert &&
			cert.rejection.reason === reason &&
			cert.rejection.offerId === "bad" &&
			cert.prefixChecks > 0,
	);
	count += cert.checks;
}
console.log(
	count,
	"manifest checks across calculator contracts and pricing boundaries",
);
await import("./check-fields.mts");
await import("./check-symbolic.mts");
