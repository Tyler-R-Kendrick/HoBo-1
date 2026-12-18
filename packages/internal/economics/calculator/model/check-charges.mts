import "./certificate-batch.mts";
import "./check-parser.mts";
import "./check-units.mts";
import "./check-wallet.mts";
import { deepStrictEqual, equal, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import {
	allocationQuote,
	allocationQuoteExact,
	type ComparisonRequest,
	compareProviders,
	convertUnits,
	decimalFromBigInt,
	divideDecimalAtMost,
	formatDecimal,
	prorate,
	roundDecimalToMultiple,
	settle,
} from "../dist/index.js";
import { verifyCoverage } from "./coverage.mts";
import "./check-placement-costs.mts";
import "./placement-terms.mts";
import "./placement-forecast.mts";
import "./placement-ranking.mts";
import "./placement-model-cost.mts";
import "./placement-units.mts";

function prove(source: string, expected: string) {
	equal(
		execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
			input: source,
			encoding: "utf8",
		}).trim(),
		expected,
	);
}
const registered = new Set([
	"PlacementAdmission",
	"PlacementForecast",
	"PlacementRanking",
	"PlacementModelCost",
	"PlacementExtras",
	"Interpreter",
	"Journal",
	"Redemption",
	"ConfigurationSearch",
	"Successor",
	"TreeRank",
	"Normalization",
	"DecimalText",
	"Wallet",
	"Purchase",
	"StageFunding",
	"DeficitKeys",
	"FundingExtension",
	"FundingMap",
	"FundingTransfer",
	"FundingWork",
	"WorkReplay",
	"GrantReplay",
	"DemandReplay",
	"OrderReplay",
	"RemainingReplay",
	"RecordReplay",
	"SettlementMap",
	"CommercialOrder",
	"CommercialFrontier",
	"ShortcutAdmission",
	"ShortcutChoice",
	"OptionalChoice",
	"DecisionCache",
	"DecisionCountdown",
	"DecisionMembership",
	"CommercialWinner",
	"ScoreAdmission",
	"VisitCertificate",
	"PendingForest",
	"SparsePath",
	"SparseSweep",
	"PrefixStability",
	"ReplayCarry",
	"ReplayFailure",
	"ReplayFlow",
	"TailThreshold",
	"JournalBlocks",
	"JournalReceipt",
	"MeterRuns",
	"MeterWitness",
	"MeterCertificate",
	"HistoryEncoding",
	"HistoryIndex",
	"OfferFailure",
	"PolicyKeys",
	"PolicyReplay",
	"LotOrder",
	"SearchFailure",
	"CertificatePrecision",
	"PrecisionBounds",
	"RiskDomain",
	"LedgerScale",
	"QuantizeAdmission",
	"RoundingPhase",
	"MeterAdmission",
	"CertificateBatch",
	"ComparisonAdmission",
	"OfferCollision",
	"ComparisonFailure",
	"RefundScan",
	"TariffAdmission",
	"TariffReplay",
	"PackageRoundTrip",
	"TariffWitness",
	"ScoreOrder",
	"SignedPrecision",
	"StableRank",
	"History",
	"Separable",
	"Unicode",
	"SampleWindow",
	"RiskFold",
	"ScoreReplay",
	"PrecisionReplay",
	"Provider",
	"ProviderOrder",
	"InvoiceFold",
	"InvoiceReplay",
	"BandFold",
	"RatePrecision",
	"Atomic",
	"RuleTransaction",
	"RoundingRefinement",
	"LotRefinement",
	"LedgerRefinement",
	"ValuationRefinement",
	"ValuationAdmission",
	"RateLookup",
	"BalanceReplay",
	"EligibilityReplay",
	"PostingOrder",
	"OperandResolution",
	"RuleEligibility",
	"Reference",
	"ReceiptReplay",
	"PredicateReplay",
	"ReferenceReplay",
	"PolicyPrefix",
	"Decision",
	"ChoiceSnapshot",
	"CommercialAdmission",
	"ClockAlignment",
	"GroupAdmission",
	"RuleWindows",
	"RejectionPhase",
	"DivisionDomain",
	"CommercialLookup",
	"MeterProjection",
	"FrontierPair",
	"ReplaySelection",
	"CertificateExit",
	"AdmissionPrefix",
	"MeterFold",
	"Units",
	"UnitLookup",
	"Parser",
	"JsonTree",
	"JsonForest",
	"Freeze",
	"Validation",
	"ValidatorErrors",
]);
for (const [name, term, mutation] of [
	[
		"Projection",
		"(fp.lt (asFloat lo) (asFloat hi))",
		"(fp.lt (asFloat hi) (asFloat lo))",
	],
	["Reservation", "(ite fits high mid)", "(ite fits mid high)"],
	["Window", "(> added 0) newValue", "(> added 1) newValue"],
	["Aggregate", "(ite (= n 0) 1 0)", "(ite (= n 0) 0 1)"],
	["Operands", "(store vars key value)", "(store vars other value)"],
	["Commitment", "(- due eligible)", "(+ due eligible)"],
	["Rounding", "(+ q offset)", "(- q offset)"],
	["Tariff", "(- after before)", "(- before after)"],
	["Lots", "(store lots i", "(store lots j"],
	["Pareto", "(* p t)", "(* p q)"],
	["Information", "store a node", "store a group"],
	["PolicyTree", "(<= a b)", "(< a b)"],
	["Distribution", "(< prefix mass)", "(> prefix mass)"],
	["Cycle", "(+ elapsed cycle)", "(+ elapsed 1)"],
	["Outcome", "(mean cash other)", "(mean other cash)"],
	["Dispatch", "at cycle", "at 86399"],
	["Policy", "(best (mean a b) (mean c d))", "(best (mean a b) (mean c b))"],
	["Inventory", "(- late (- due first))", "(+ late (- due first))"],
	["Invoice", "(- gross (* gross discount))", "(+ gross (* gross discount))"],
	["TailRisk", "mass weight)", "weight mass)"],
	["Metering", "9999", "0"],
	["Frontier", "(< candidate rival)", "(> candidate rival)"],
	["Coverage", "(- billed spent)", "(+ billed spent)"],
	["Schedule", "(< t end)", "(<= t end)"],
	["Decimal", "(* x b)", "(* x a)"],
	["Charges", "(+ wallet paid bonus)", "(+ wallet paid)"],
	["Allocation", "(+ paid (- scale 1))", "paid"],
	["Settlement", "(- (hi x) start)", "(hi x)"],
	["Composition", "(- before credit)", "(+ before credit)"],
	["Dominance", "(>= have other)", "(<= have other)"],
] as const) {
	registered.add(name);
	const proof = readFileSync(
		new URL(`./${name}.smt2`, import.meta.url),
		"utf8",
	);
	prove(proof, "sat\nunsat");
	prove(proof.replace(term, mutation), "sat\nsat");
}
deepStrictEqual(
	readdirSync(new URL(".", import.meta.url))
		.filter((f) => f.endsWith(".smt2"))
		.sort(),
	Array.from(registered, (n) => `${n}.smt2`).sort(),
);
verifyCoverage(registered);
const redemption = readFileSync(
	new URL("./Redemption.smt2", import.meta.url),
	"utf8",
);
prove(redemption, "unsat");
for (const [from, to] of [
	["(< used limit)", "(<= used limit)"],
	["(= group 0)", "(<= group 1)"],
	["(<= rebate net)", "true"],
] as const)
	prove(redemption.replace(from, to), "sat");
const journal = readFileSync(
	new URL("./Journal.smt2", import.meta.url),
	"utf8",
);
prove(journal, "unsat");
for (const [from, to] of [
	["(+ expired n)", "expired"],
	["(+ spent n)", "spent"],
	["(- total n)", "(+ total n)"],
	["(= uses 0)", "(<= uses 1)"],
	["1 breached)", "1 0)"],
] as const)
	prove(journal.replace(from, to), "sat");
const pact = JSON.parse(
	readFileSync(
		new URL("../contracts/pacts/compare.pact.json", import.meta.url),
		"utf8",
	),
);
for (const interaction of pact.interactions) {
	const results = compareProviders(interaction.request.body);
	deepStrictEqual(
		results.map((row) => {
			if (row.status !== "estimated") throw new Error(row.status);
			const { id, cash, usage, remaining } = row;
			return { id, cash, usage, remaining };
		}),
		interaction.response.body,
	);
}
let cases = 0;
for (let n = -20; n <= 20; n++)
	for (let d = 1; d <= 9; d++) {
		for (const mode of ["ceil", "floor", "half-up"] as const) {
			const rounded = roundDecimalToMultiple(
				decimalFromBigInt(BigInt(n)),
				decimalFromBigInt(BigInt(d)),
				mode,
			);
			if (!rounded) throw new Error("missing result");
			const count =
				mode === "ceil"
					? Math.ceil(n / d)
					: mode === "floor"
						? Math.floor(n / d)
						: Math.sign(n) * Math.round(Math.abs(n) / d);
			equal(formatDecimal(rounded), String(count * d));
			cases++;
		}
	}
for (let n = 0; n <= 20; n++)
	for (let used = 0; used <= 9; used++) {
		const result = allocationQuote(0.6, [used / 10], n / 10, 3);
		equal(
			result.paid,
			Math.ceil((3 * Math.max(0, n - Math.max(6 - used, 0))) / 10),
		);
		cases++;
	}
const sample: ComparisonRequest = pact.interactions[0].request.body;
const [direct, prepaid] = sample.offers;
if (!prepaid) throw new Error("missing prepaid offer");
const meter = direct.rates[0];
const demand = sample.usage[0];
for (const mode of ["graduated", "volume", "package"] as const)
	for (let baseline = 0; baseline < 8; baseline++)
		for (let q = 0; q < 10; q++) {
			const rate = {
				...meter,
				mode,
				per: mode === "package" ? "3" : "1",
				baseline: String(baseline),
				bands: [
					{ from: "0", price: "4", flat: "0" },
					...(mode === "package" ? [] : [{ from: "4", price: "2", flat: "1" }]),
				],
			} satisfies typeof meter;
			const reference = (n: number) =>
				mode === "package"
					? Math.ceil(n / 3) * 4
					: mode === "volume"
						? n < 4
							? 4 * n
							: 1 + 2 * n
						: 4 * Math.min(4, n) + (n > 4 ? 1 + 2 * (n - 4) : 0);
			const [row] = compareProviders({
				...sample,
				usage: [{ ...demand, quantity: String(q) }],
				offers: [{ ...direct, rates: [rate] }],
			});
			if (row?.status !== "estimated") throw new Error("missing tier");
			equal(row.cash, String(reference(baseline + q) - reference(baseline)));
			cases++;
		}
const pack = prepaid.bundles?.[0];
if (!pack) throw new Error("missing bundle");
const grant = (asset: string, n: number) => ({ asset, amount: String(n) });
for (let previous = 0; previous < 3; previous++)
	for (let a = 0; a <= 14; a++)
		for (let b = 0; b <= 8; b++)
			for (const at of [1, 2, 3]) {
				const usage = [
					{ ...demand, quantity: String(a) },
					{ ...demand, dimension: "output", quantity: String(b) },
				] satisfies ComparisonRequest["usage"];
				const rates = usage.map(
					(i) =>
						({
							...meter,
							dimension: i.dimension,
							settlement: i.dimension,
							per: "1",
							bands: [{ from: "0", price: "1", flat: "0" }],
						}) satisfies typeof meter,
				);
				if (!rates[0] || !rates[1]) throw new Error("missing oracle rates");
				const asset = demand.dimension;
				const [row] = compareProviders({
					at,
					budget: "5",
					usage,
					offers: [
						{
							...prepaid,
							rates: [rates[0], rates[1]],
							balances: [{ ...grant(asset, 1), expires: 2 }],
							bundles: [
								{
									...pack,
									purchased: previous,
									price: "4",
									limit: 3,
									stages: [
										{
											after: 0,
											discountBps: 0,
											rewards: [grant(asset, 5), grant("output", 1)],
										},
										{
											after: 1,
											discountBps: 5000,
											rewards: [grant(asset, 3), grant("output", 2)],
										},
									],
								},
								{
									...pack,
									id: "mix",
									price: "3",
									starts: 2,
									expires: 3,
									stages: [
										{
											after: 0,
											discountBps: 0,
											rewards: [grant(asset, 2), grant("output", 4)],
										},
									],
								},
							],
						},
					],
				});
				let expected = Infinity;
				for (let i = 0; i <= 3 - previous; i++)
					for (let j = 0; j <= (at === 2 ? 2 : 0); j++) {
						const bonus = previous === 0 && i > 0 ? 1 : 0;
						if (
							3 * i + bonus * 2 + 2 * j + (at === 1 ? 1 : 0) >= a &&
							2 * i - bonus + 4 * j >= b
						)
							expected = Math.min(expected, 2 * i + 2 * bonus + 3 * j);
					}
				if (row?.status === "estimated") {
					equal(row.cash, String(expected));
					equal(row.withinBudget, expected <= 5);
				} else {
					equal(row?.status, "insufficient-credits");
					equal(expected, Infinity);
				}
				cases++;
			}
throws(() =>
	compareProviders({
		...sample,
		offers: [direct, { ...prepaid, currency: "GBP" }],
	}),
);
for (const at of [9, 10, 11, 12])
	for (let q = 0; q < 12; q++)
		for (let limit = 0; limit <= 10; limit++) {
			const [result] = compareProviders({
				at,
				budget: String(limit),
				usage: [
					{ ...demand, quantity: String(q) },
					{ ...demand, dimension: "cache", quantity: "3" },
				],
				offers: [
					{
						...direct,
						rates: [
							{
								...meter,
								bands: [{ price: "2", from: "0", flat: "0" }],
								per: "1",
								adjustments: [
									{
										factor: "0.5",
										deduction: "0",
										minimum: "0",
										starts: 10,
										expires: 12,
										dimension: "cache",
										threshold: "3",
									},
									{ factor: "1.5", deduction: "1", minimum: "2", maximum: "9" },
								],
							},
							{
								...meter,
								dimension: "cache",
								bands: [{ price: "0.00000000000000001", from: "0", flat: "0" }],
							},
						],
					},
				],
			});
			if (result?.status !== "estimated")
				throw new Error("missing adjusted estimate");
			const integer = Math.min(
				18,
				Math.max(4, (at === 10 || at === 11 ? 3 : 6) * q - 2),
			);
			const expected = BigInt(integer) * 5n * 10n ** 22n + 3n;
			equal(result.cash.replace(".", "").replace(/^0+/u, ""), String(expected));
			equal(result.withinBudget, expected <= BigInt(limit) * 10n ** 23n);
			cases++;
		}

for (let bill = 0; bill <= 9; bill++)
	for (let credit = 0; credit <= 9; credit++)
		for (let due = 0; due <= 9; due++) {
			const units = (n: number) => decimalFromBigInt(BigInt(n));
			const spent = Math.min(bill, credit);
			const basis = prorate(units(spent), units(3), units(4));
			if (!basis) throw new Error("missing basis");
			const result = settle(
				{ billed: units(bill), effective: units(bill), dueNow: units(due) },
				units(credit),
				basis,
			);
			equal(formatDecimal(result.billed), String(bill - spent));
			equal(formatDecimal(result.dueNow), String(Math.max(0, due - spent)));
			equal(formatDecimal(result.remaining), String(credit - spent));
			equal(formatDecimal(result.effective), String(bill - spent * 0.25));
			equal(
				convertUnits(String(bill), "MTok", "token"),
				String(bill * 1000000),
			);
			equal(
				convertUnits(String(bill), "GiB", "byte"),
				String(bill * 1073741824),
			);
			cases++;
		}

console.log(
	cases,
	"compiled pricing refinements and symbolic models with negative controls passed",
);
deepStrictEqual(allocationQuoteExact("1.1", ["0.6", "0.1"], "0.4", "3"), {
	free: "0.4",
	reservedFree: "0.4",
	paid: "0",
});
equal(
	allocationQuoteExact("0", [], "9007199254740993", "3").paid,
	"27021597764222979",
);
throws(() => allocationQuote(0, [], Number.MAX_SAFE_INTEGER, 3), RangeError);
equal(divideDecimalAtMost(Number.MIN_VALUE, 2), 0);
equal(divideDecimalAtMost(0.3, 3), 0.1);
equal(allocationQuote(0.3, [0.1], 0.2, 123).paid, 0);
