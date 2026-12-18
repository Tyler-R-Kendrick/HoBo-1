import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
	invoiceKernel,
	offerIdentity,
} from "../../internal/economics/calculator/model/check-wallet.mts";
import { verifyCompiler } from "../../internal/economics/routing/model/compiler.mts";
import { eventRanking } from "../../internal/economics/routing/model/compose.mts";
import { verifyQuote } from "../../internal/economics/routing/model/expansion.mts";
import { verifyFrontier } from "../../internal/economics/routing/model/frontier.mts";
import { dispatchContext, observationContexts } from "./mailbox.mts";

const { terms } = verifyCompiler();
const { quoteContext, quoteFactors } = verifyQuote();
function compile(key: string, bindings: string) {
	const body = terms.get(key);
	ok(body, key);
	return `(let (${bindings}) ${body})`;
}
const source = readFileSync(
	new URL("InvoiceDispatch.smt2", import.meta.url),
	"utf8",
);
const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
const projected = `
(define-fun allocated () Int ${compile("fixed", "(reserved (ite resourceUsed 1 0))(rent micros)")})
(define-fun marginal () Int ${compile("charge", "(load consumedUnits)(rate unitPrice)")})
(define-fun invoice () Int ${compile("scenario", "(cash (+ otherCharges marginal))(fixed (+ otherFixed allocated))")})
(define-fun budgetBit () Int ${compile("budget", "(bill invoice)(budget ceilingMicros)")})`;
const [pricing, observation] = source.split("; observation");
ok(pricing && observation);
const [intake, invoice] = pricing.split("; invoice");
ok(intake);
ok(invoice);
const gates = [dispatchContext, quoteContext, intake].join("\n");
strictEqual(check(gates), "unsat\nsat\nunsat\nsat\nsat");
for (const [from, to] of [
	["observationPassed comparisonReturned", "observationPassed"],
	["(= quote_batch 0)", "(= quote_item 0)"],
	["(= quote_batch 0)", "(= quote_result 0)"],

	["(> quote_scale 6)", "false"],
	["(< coefficient 0)", "false"],
	["(>= micros quote_limit)", "false"],
] as const)
	strictEqual(check(gates.replace(from, to)).split("\n")[2], "sat", from);
for (const [before, after] of [
	[
		"(and networkParsed pricingParsed observationPassed comparisonReturned",
		"(and pricingParsed observationPassed comparisonReturned",
	],
	[
		"(and networkParsed pricingParsed observationPassed comparisonReturned",
		"(and networkParsed observationPassed comparisonReturned",
	],
	[
		"(and networkParsed pricingParsed observationPassed comparisonReturned",
		"(and networkParsed pricingParsed comparisonReturned",
	],
	["(and routed dispatch)", "(and quoted dispatch)"],
	["(and routed (not reject))", "(not reject)"],
	["(and routed (or held reserve settled))", "(or held reserve settled)"],
	["(ite (= firstError 0) laterError firstError)", "firstError"],
	["(ite (= previousError 0) semanticError previousError)", "semanticError"],
	["(= routeError 0)", "true"],
] as const)
	strictEqual(
		check(gates.replace(before, after)).split("\n")[0],
		"sat",
		before,
	);
const joins = observationContexts.map((context, places) =>
	observation
		.replace("; compiled observation", context)
		.replace("@places", String(10n ** BigInt(places))),
);
ok(joins.length > 0);
const invoiceScripts: string[] = [];
for (const scale of quoteFactors.keys()) {
	const script = [
		dispatchContext,
		quoteContext,
		intake.split("(push)")[0],
		invoiceKernel,
		`(assert (= quote_scale ${scale}))`,
		invoice
			.replace("@decimal", String(10 ** scale))
			.replace("; projected", projected),
	].join("\n");
	invoiceScripts.push(script);
	strictEqual(check(script), "unsat\nunsat\nsat\nsat\nsat", String(scale));
	strictEqual(
		check(`${script}\n${joins.join("\n")}`),
		`unsat\nunsat\nsat\nsat\nsat${"\nunsat\nsat".repeat(joins.length)}`,
	);
	if (scale === 6) {
		const sample = joins.at(-1);
		ok(sample);
		for (const link of [
			"(= wire_micros ceilingMicros)",
			"(= wire_seenAt observed)",
			"(= wire_bill invoice)",
			"(= observationPassed wire_accepted)",
		]) {
			strictEqual(
				check(`${script}\n${sample.replace(link, "true")}`).split("\n")[5],
				"sat",
				link,
			);
		}
		for (const [from, to] of [
			["(=> quote_parsed (= (* price 1000000) coefficient))", "true"],
			["(rent micros)", "(rent 0)"],
			["(bill invoice)", "(bill otherFixed)"],
			["(* (ite remainingChecks 1 0) budgetBit)", "(ite remainingChecks 1 0)"],
			["(= previousPrice previousReference)", "true"],
		] as const) {
			strictEqual(check(script.replace(from, to)).split("\n")[1], "sat", from);
		}
	}
}
console.log(
	joins.length * quoteFactors.length,
	"invoice and observation scale pairs proved through dispatch",
);
const keySource = readFileSync(
	new URL(
		"../../internal/economics/routing/model/QuoteKeys.smt2",
		import.meta.url,
	),
	"utf8",
);
const table = keySource.split("(check-sat)")[0];
ok(table);
ok(table.includes("(define-fun effective"));
const coverage = readFileSync(
	new URL("DispatchCoverage.smt2", import.meta.url),
	"utf8",
);
const keyProof = [
	dispatchContext,
	quoteContext,
	intake.split("(push)")[0],
	offerIdentity,
	table.replace("(set-logic QF_AUFLIA)", ""),
].join("\n");
for (const wire of observationContexts) {
	const checked = [keyProof, wire, coverage].join("\n");
	strictEqual(
		check(checked),
		"unsat\nsat\nunsat\nsat\nsat\nsat\nunsat\nsat\nsat",
	);
}
const firstWire = observationContexts[0];
ok(firstWire);
const coverageCase = [keyProof, firstWire, coverage].join("\n");
for (const [from, to] of [
	["(= observationPassed wire_accepted)", "true"],
	["(not (duplicateOffers (- wire_offers 1) distinctOffers))", "true"],
	["(= size wire_resources)", "true"],
	["(=> quoted (prefixCovered processedOffers count 0))", "true"],
	["(contains remainder (missing probe))", "true"],
	["(ite (select seen k) (select amounts k) fallback)", "fallback"],
	["(and routed dispatch)", "dispatch"],
] as const)
	strictEqual(
		check(coverageCase.replace(from, to)).split("\n")[2],
		"sat",
		from,
	);
console.log(
	"Every dispatched resource resolves to a calculator quote at every supported budget scale",
);

for (const [from, to] of [
	["(ite freshKey 1 0)", "0"],
	[
		"(reachable (+ processedOffers 1) (+ priorKeys (ite freshKey 1 0)))",
		"true",
	],
	["(not (duplicateOffers (- wire_offers 1) distinctOffers))", "true"],
	["(+ processedOffers 1)", "processedOffers"],
	["(= (+ r k) distinctOffers)", "(= (+ 1 r k) distinctOffers)"],
] as const)
	strictEqual(
		check(coverageCase.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);

const binding = readFileSync(
	new URL("DispatchBinding.smt2", import.meta.url),
	"utf8",
).replace(
	"@rent",
	compile("fixed", "(reserved (ite resourceUsed 1 0))(rent (effective probe))"),
);
const writeMap = table
	.replace("(set-logic QF_AUFLIA)", "")
	.replace("(declare-const price Int)", "")
	.replace("(store amounts key price)", "(store amounts key micros)");
ok(writeMap.includes("(store amounts key micros)"));
for (const [scale, script] of invoiceScripts.entries()) {
	const linked = [script, writeMap, binding].join("\n");
	strictEqual(
		check(linked),
		"unsat\nunsat\nsat\nsat\nsat\nunsat\nsat\nsat\nunsat\nsat\nsat",
	);
	if (scale === 6) {
		for (const [from, to, slot] of [
			["(store amounts key micros)", "(store amounts key fallback)", 5],
			["(store amounts key micros)", "(store amounts probe micros)", 5],
			["(= (select expectedAt key) referencePrice)", "true", 5],
			["(agrees seen amounts probe)", "true", 5],
			["(= count size)", "true", 8],
			["(rent (effective probe))", "(rent fallback)", 8],
			["(+ fixedPrefix selectedRent)", "selectedRent", 8],
		] as const)
			strictEqual(
				check(linked.replace(from, to)).split("\n")[slot],
				"sat",
				from,
			);
	}
}

for (const [from, to] of [
	["(ite repeat 0 1)", "1"],
	["(- wire_offers n)", "(+ wire_offers n)"],
	["(< k n)", "(<= k n)"],
	["(= successor distinctOffers)", "true"],
] as const)
	strictEqual(
		check(coverageCase.replace(from, to)).split("\n")[6],
		"sat",
		from,
	);

const solverContext = verifyFrontier();
const ranked = eventRanking();
ok(ranked.startsWith(solverContext));
const rows = ranked.slice(solverContext.length).split("(check-sat-using")[0];
ok(rows?.includes("rival_failedTotal"));
const eventResult = readFileSync(
	new URL("EventDispatch.smt2", import.meta.url),
	"utf8",
);
for (const [scale, script] of invoiceScripts.entries()) {
	const account = script.split("(define-fun validity")[0];
	ok(account?.includes("(define-fun referenceBill"));
	const linked = [account, rows, eventResult]
		.join("\n")
		.replaceAll(
			"(check-sat)",
			"(check-sat-using (then (using-params simplify :som true) solve-eqs smt))",
		);
	strictEqual(check(linked), "unsat\nunsat\nsat\nsat", String(scale));
	if (scale === 6) {
		for (const [from, to] of [
			["(+ otherFixed allocated)", "otherFixed"],
			["(+ otherCharges marginal)", "otherCharges"],
			["(= selected_budget ceilingMicros)", "true"],
			["(= answer successCode)", "found"],
			["(le f rival) (<= (value chosen) (value f))", "true"],
		] as const)
			strictEqual(
				check(linked.replaceAll(from, to)).split("\n")[1],
				"sat",
				from,
			);
	}
}
console.log(
	"Issued invoices meet the event budget and minimize the selected objective over all feasible rivals",
);
const quoteInvariant = binding.split("(push)")[0];
ok(quoteInvariant?.includes("(define-fun agrees"));
const dual = readFileSync(
	new URL("SharedQuote.smt2", import.meta.url),
	"utf8",
).replace(
	"@rent",
	compile("fixed", "(reserved (ite uses 1 0))(rent (effective probe))"),
);
const compareQuotes = [
	dispatchContext,
	rows,
	table.replace("(set-logic QF_AUFLIA)", ""),
	quoteInvariant,
	dual,
]
	.join("\n")
	.replaceAll(
		"(check-sat)",
		"(check-sat-using (then (using-params simplify :som true) solve-eqs smt))",
	);
strictEqual(check(compareQuotes), "unsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(rent (effective probe))", "(rent fallback)"],
	["(= count size)", "true"],
	["(agrees seen amounts probe)", "true"],
	["(rent rivalUses)", "(rent winnerUses)"],
	["(rent winnerUses)", "(rent rivalUses)"],
	["(= selected_budget rival_budget)", "true"],
	[
		"(/ (to_real variableCost) 10000000000.0)",
		"(/ (to_real variableCost) 1000000.0)",
	],
	["(= answer successCode)", "found"],
] as const)
	strictEqual(
		check(compareQuotes.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
console.log(
	"Shared quote selection preserves the exact currency objective and both event budgets for arbitrary resource subsets",
);
