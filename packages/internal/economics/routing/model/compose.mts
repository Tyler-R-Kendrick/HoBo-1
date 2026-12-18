import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { verifyCompiler } from "./compiler.mts";
import { verifyExpansion } from "./expansion.mts";
import { verifyFrontier } from "./frontier.mts";
import { read } from "./syntax.mts";

let verified: ((rows?: string) => string) | undefined;
export function eventRanking(rows?: string) {
	return verifyComposition()(rows);
}
export function verifyComposition() {
	if (verified) return verified;
	const quoteFactors = verifyExpansion();
	const { declarations, terms } = verifyCompiler();
	function term(id: string, ...inputs: [string, string][]) {
		const body = terms.get(id);
		ok(body, id);
		return inputs.length
			? `(let (${inputs.map(([name, value]) => `(${name} ${value})`).join(" ")}) ${body})`
			: body;
	}
	const run = (input: string) =>
		execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
			input,
			encoding: "utf8",
		}).trim();
	const proof = read("QuoteComposition.smt2").replace(
		"; compiler",
		declarations,
	);
	for (const [scale, factor] of quoteFactors.entries()) {
		const quote = `(* coefficient ${factor})`;
		const generated = [
			["denominator", String(10 ** scale)],
			["quotedFixed", term("fixed", ["rent", quote])],
			["unitCharge", term("charge")],
			["movement", term("move")],
			[
				"scenarioBill",
				term("scenario", ["fixed", "fixedTotal"], ["cash", "variableTotal"]),
			],
			["passes", term("budget", ["bill", "scenarioBill"])],
			[
				"weighted",
				term("expected", ["fixed", "fixedTotal"], ["cash", "variableTotal"]),
			],
		] as const;
		const lines = generated.map(
			([id, body]) => `(define-fun ${id} () Int ${body})`,
		);
		const script = proof
			.replace("; generated", lines.slice(0, 4).join("\n"))
			.replace("; aggregate", lines.slice(4).join("\n"));
		strictEqual(run(script), "sat\nunsat\nsat\nsat");
		for (const [before, after] of [
			[quote, "0"],
			["(bill scenarioBill)", "(bill variableTotal)"],
			["(fixed fixedTotal)", "(fixed 0)"],
		] as const) {
			strictEqual(
				run(script.replace(before, after)),
				"sat\nsat\nsat\nsat",
				before,
			);
		}
	}
	console.log(
		"Compiled quote, scenario cost, budget and normalized expectation compose at every admitted scale",
	);
	const keys = read("QuoteKeys.smt2");
	strictEqual(run(keys), "sat\nsat\nunsat\nsat\nunsat");
	strictEqual(
		run(keys.replace("(= count size)", "(<= count size)")),
		"sat\nsat\nunsat\nsat\nsat",
	);
	strictEqual(
		run(
			keys.replace(
				"(missing key) (>= price",
				"(select resources key) (>= price",
			),
		),
		"sat\nsat\nsat\nsat\nunsat",
	);
	const counting = read("QuoteCount.smt2");
	strictEqual(run(counting), "sat\nunsat\nunsat\nsat\nunsat");
	strictEqual(
		run(counting.replace("(and absent (not here))", "absent")),
		"sat\nunsat\nunsat\nsat\nsat",
	);

	const solverContext = verifyFrontier();
	const foldTerms = [
		["bitSelection", term("select")],
		[
			"nextLoad",
			term("load", ["load", "occupied"], ["chosen", "bitSelection"]),
		],
		["finalHop", term("hop", ["load", "nextLoad"])],
		[
			"elapsed",
			term(
				"latency",
				["chosen", "bitSelection"],
				["pathDelay", "(+ pathDelay finalHop)"],
			),
		],
		[
			"nextDelay",
			term("maximum", ["delay", "previousLatency"], ["latency", "elapsed"]),
		],
		[
			"variable",
			`(+ previousVariable ${term("charge", ["load", "nextLoad"])} ${term("move")})`,
		],
		["rental", term("fixed")],
		["nextBill", term("scenario", ["cash", "variable"])],
		["nextExpected", `(+ incurred ${term("expected", ["cash", "variable"])})`],
		["nextPeak", term("peak", ["peak", "duration"], ["delay", "nextDelay"])],
		["nextRisk", `(+ dropped ${term("risk")})`],
		[
			"nextPassed",
			`(* passed (bit demandValid) ${[
				term("admission", ["chosen", "bitSelection"]),
				term("recover", ["chosen", "bitSelection"]),
				term("capacity", ["load", "nextLoad"]),
				term("deadline", ["latency", "elapsed"]),
				term("budget", ["bill", "nextBill"]),
			].join(" ")})`,
		],
		[
			"validBit",
			`(* nextPassed ${term("availability", ["risk", "nextRisk"])})`,
		],
	] as const;
	const network = `${declarations}\n${read("NetworkFold.smt2").replace("; operations", foldTerms.map(([name, body]) => `(define-fun ${name} () Int ${body})`).join("\n"))}`;
	strictEqual(run(network), "sat\nunsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(bill nextBill)", "(bill variable)"],
		["(risk nextRisk)", "(risk dropped)"],
		["(delay nextDelay)", "(delay previousLatency)"],
		["(load nextLoad)", "(load priorLoad)"],
		["(pathDelay (+ pathDelay finalHop))", "(pathDelay pathDelay)"],
		["(chosen bitSelection)", "(chosen served)"],
		["(+ incurred", "(+ earlierExpected"],
	] as const)
		strictEqual(run(network.replaceAll(from, to)).split("\n")[1], "sat", from);
	console.log(
		"Network load, feasibility and all objective registers compose across scenario prefixes",
	);
	function rowLaw(
		validity: string,
		score: string[],
		ref: string,
		expected: string[],
	) {
		strictEqual(score.length, 3);
		strictEqual(expected.length, 3);
		return `(and (= ${validity} ${ref}) ${score.map((component, i) => `(= ${component} ${expected[i]})`).join(" ")})`;
	}
	const law = rowLaw(
		"(distinct validBit 0)",
		["nextExpected", "nextPeak", "nextRisk"],
		"referenceValid",
		["referenceCost", "referencePeak", "referenceRisk"],
	);
	const prelude = network.slice(0, network.indexOf("(check-sat)"));
	strictEqual(run(`${prelude}(assert (not ${law}))(check-sat)`), "unsat");
	const instance = (id: string, name: string) =>
		`(assert ${rowLaw(
			`(select valid ${id})`,
			["cash", "delay", "risk"].map((key) => `(${key} (select scores ${id}))`),
			`${name}Valid`,
			["Cost", "Peak", "Risk"].map((key) => name + key),
		)})`;
	const bindings = `${instance("bestRank", "selected")}\n${instance("rank", "rival")}`;
	function ranking(rows: string) {
		return solverContext + read("NetworkResult.smt2").replace("; rows", rows);
	}
	strictEqual(run(ranking(bindings)), "sat\nunsat\nsat\nsat\nsat");
	for (const name of ["selected", "rival"])
		for (const field of ["Valid", "Cost", "Peak", "Risk"]) {
			const id = name + field;
			const altered = `(declare-const free ${field === "Valid" ? "Bool" : "Int"})${bindings.replace(id, "free")}`;
			strictEqual(run(ranking(altered)).split("\n")[1], "sat", id);
		}
	console.log(
		"Network feasibility and reference objectives transfer through the checked solver invariant",
	);

	const eventTerms = [
		["eventBill", term("scenario")],
		["withinBudget", term("budget", ["bill", "eventBill"])],
		["weighted", term("expected")],
		["nextRisk", `(+ risk ${term("risk")})`],
		["nextPeak", term("peak")],
		["available", term("availability", ["risk", "nextRisk"])],
	] as const;
	const events =
		declarations +
		"\n" +
		read("EventFold.smt2")
			.replace(
				"@compiled",
				eventTerms
					.map(([key, value]) => `(define-fun ${key} () Int ${value})`)
					.join("\n"),
			)
			.replaceAll(
				"(check-sat)",
				"(check-sat-using (then (using-params simplify :som true) solve-eqs smt))",
			);
	strictEqual(run(events), "unsat\nunsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["true 0 0 0 1", "true 0 0 0 0"],
		["(+ spent weighted)", "weighted"],
		["(flag rules)", "1"],
		["(* passed", "(* 1"],
		["(bill eventBill)", "(bill cash)"],
		["(risk nextRisk)", "(risk risk)"],
		["(+ risk ", "(+ 0 "],
		["(* 10000 fixed)", "fixed"],
		["(> worst delay)", "(< worst delay)"],
	] as const)
		strictEqual(
			run(events.replace(from, to)).split("\n")[
				from.startsWith("true") ? 0 : 1
			],
			"sat",
			from,
		);
	console.log(
		"Event induction preserves normalized shared costs, all hard constraints, peak and failed mass including zero-weight events",
	);
	const streams = [
		["fits", term("capacity")],
		["charge", term("charge")],
		["transfer", term("move")],
		["admitted", term("admission")],
		["recovers", term("recover")],
		["rental", term("fixed")],
		["measured", term("latency")],
		["onTime", term("deadline", ["latency", "measured"])],
		["maximum", term("maximum", ["latency", "measured"])],
		[
			"composedBill",
			term("scenario", ["cash", "nextCash"], ["fixed", "nextFixed"]),
		],
	] as const;
	function passes(mutate?: string) {
		let proof = read("IndependentFolds.smt2");
		for (const [id, body] of streams)
			proof = proof.replace(
				"@" + id,
				`(define-fun ${id} () Int ${mutate === id ? `(+ 1 ${body})` : body})`,
			);
		return run(
			declarations +
				"\n" +
				proof.replaceAll(
					"(check-sat)",
					"(check-sat-using (then (using-params simplify :som true) solve-eqs smt))",
				),
		);
	}
	strictEqual(passes(), "sat\nunsat");
	for (const [id] of streams) strictEqual(passes(id), "sat\nsat", id);
	console.log(
		"Independent resource, demand, path, reservation and timing folds preserve the scenario bill and checks",
	);
	const endOfEvent = events.indexOf("(define-fun preserved");
	ok(endOfEvent > 0);
	const prefixEvent = events
		.slice(0, endOfEvent)
		.replace("(set-logic ALL)", "")
		.replace(/\(push\)\(assert \(not empty\)\).*\(pop\)/, "");
	ok(!prefixEvent.includes("check-sat"));
	const eventNames = new Set(
		Array.from(
			prefixEvent.matchAll(/\((?:declare-const|define-fun) (\w+)\b/g),
			(x) => x[1],
		),
	);
	function evaluatedRow(
		id: string,
		name: string,
		template = read("EventResult.smt2"),
	) {
		const local = (sym: string) => name + "_" + sym;
		const context = prefixEvent.replace(/\b\w+\b/g, (s) =>
			eventNames.has(s) ? local(s) : s,
		);
		const finalRow = template.replaceAll("@name", name).replaceAll("@id", id);
		return context + finalRow;
	}
	const observedRows =
		evaluatedRow("bestRank", "selected") + "\n" + evaluatedRow("rank", "rival");
	const eventRanking = (rows = observedRows) =>
		ranking(rows).replaceAll(
			"(check-sat)",
			"(check-sat-using (then (using-params simplify :som true) solve-eqs smt))",
		);
	strictEqual(run(eventRanking()), "sat\nunsat\nsat\nsat\nsat");

	for (const name of ["selected", "rival"]) {
		for (const [from, to] of [
			[
				"(* @name_nextPassed @name_available)",
				name === "selected" ? "@name_nextPassed" : "0",
			],
			[
				"@name_nextSpent",
				name === "selected" ? "@name_spent" : "(+ @name_nextSpent 1)",
			],
			[
				"@name_nextPeak",
				name === "selected" ? "@name_peak" : "(+ @name_nextPeak 1)",
			],
			[
				"@name_nextRisk",
				name === "selected" ? "@name_risk" : "(+ @name_nextRisk 1)",
			],
			name === "selected"
				? (["(= @name_nextMass 10000)", "true"] as const)
				: (["(* 10000 @name_fixed)", "@name_fixed"] as const),
		] as const) {
			const broken = read("EventResult.smt2").replace(from, to);
			const edited =
				evaluatedRow(
					"bestRank",
					"selected",
					name === "selected" ? broken : undefined,
				) +
				"\n" +
				evaluatedRow("rank", "rival", name === "rival" ? broken : undefined);
			strictEqual(run(eventRanking(edited)).split("\n")[1], "sat", from);
		}
	}
	console.log(
		"Both normalized event folds imply the solver outcome against every rival across all objectives",
	);
	const definitions = prefixEvent
		.slice(prefixEvent.indexOf("(define-fun nextMass"))
		.trim()
		.split("\n");
	const body = definitions.reduceRight((inner, line) => {
		const match = /^\(define-fun (\w+) \(\) (?:Int|Bool) (.+)\)$/.exec(line);
		ok(match, line);
		return `(let ((${match[1]} ${match[2]})) ${inner})`;
	}, "(totals nextMass variableTotal failedTotal worstDelay legal nextSpent nextRisk nextPeak nextPassed)");
	const projection =
		prefixEvent + read("EventPivot.smt2").replace("@body", body);
	strictEqual(run(projection), "unsat\nsat\nsat");
	for (const [from, to] of [
		["(spent (totalSpent before))", "(spent 0)"],
		["(passed (totalPassed before))", "(passed 1)"],
		["(peak (totalPeak before))", "(peak 0)"],
		["(risk (totalRisk before))", "(risk 0)"],
		["(variablePaid (totalPaid before))", "(variablePaid 0)"],
		["(mass (totalMass before))", "(mass 0)"],
	] as const)
		strictEqual(run(projection.replace(from, to)).split("\n")[0], "sat", from);
	console.log(
		"An arbitrary event can be isolated across every subsequent event without changing feasibility or any objective",
	);
	verified = eventRanking;
	return verified;
}
