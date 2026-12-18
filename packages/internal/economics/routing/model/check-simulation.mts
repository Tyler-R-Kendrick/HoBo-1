import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { decimalTextContext } from "../../calculator/model/check-decimal.mts";
import { verifyCompiler } from "./compiler.mts";
import { verifyInstructions } from "./instructions.mts";
import { bind, parse } from "./syntax.mts";

const read = (file: string) =>
	readFileSync(new URL(file, import.meta.url), "utf8");
let verified:
	| Readonly<{ baselineRank: string; baselineProjection: string }>
	| undefined;
export function verifySimulation() {
	if (verified) return verified;
	const holes = new Map<string, ts.Node>();
	bind(
		parse(`import { compareDecimal, parseDecimal } from "@hobo/economics-calculator";
import { parseNetwork } from "./_generated/cue/data_models/parse.js";
import { route } from "./solver.js";
export function summarize(input, plan) {
    const network = parseNetwork(input);
    if (plan.scenarios.length !== network.events.length ||
        network.events.reduce((mass, e) => mass + e.probabilityBps, 0) !== 10000)
        throw new RangeError("incomplete probability distribution");
    const samples = plan.scenarios.map((s, i) => {
        const e = network.events[i];
        if (!e || s.event !== e.id)
            throw new RangeError("scenario evidence mismatch");
        return {
            value: s.served ? s.latencyMs : undefined,
            weight: e.probabilityBps,
        };
    });
    function order(a, b) {
        const x = parseDecimal(a), y = parseDecimal(b);
        if (!x || !y)
            throw new RangeError("invalid latency");
        return compareDecimal(x, y);
    }
    samples.sort((a, b) => a.value === undefined
        ? b.value === undefined
            ? $bothMissing
            : $leftMissing
        : b.value === undefined
            ? $rightMissing
            : $compareLatency);
    function percentile(rank) {
        let mass = 0;
        for (const s of samples) {
            mass += s.weight;
            if ($rank)
                return s.value ?? "outage";
        }
        throw new RangeError("incomplete probability distribution");
    }
    return {
        expectedMicros: plan.expectedMicros,
        p95Ms: percentile(9500),
        p99Ms: percentile(9900),
        worstServedMs: plan.worstLatencyMs,
        availabilityBps: $uptime,
        reserved: plan.reserved.slice(),
    };
}
export function simulate(snapshots, dwellSeconds) {
    if ($invalidDwell)
        throw new RangeError("invalid dwell");
    let last = -1;
    const active = new Map();
    return snapshots.map((snapshot) => {
        const n = parseNetwork(snapshot);
        if ($clock)
            throw new RangeError("snapshots must be chronological");
        last = n.now;
        const stateless = new Set(n.demands.filter((d) => $stateless).map((d) => d.id));
        for (const id of active.keys())
            if ($purge)
                active.delete(id);
        const network = parseNetwork({
            ...n,
            demands: n.demands.map((d) => {
                const prior = active.get(d.id);
                if ($ignorePrior)
                    return d;
                return {
                    ...d,
                    incumbent: prior.id,
                    lockedUntil: $lock,
                };
            }),
        });
        const decision = route(network);
        if ($admitted) {
            for (const assignment of decision.plan.scenarios[0]?.routes ?? []) {
                if ($skipAssignment)
                    continue;
                const prior = active.get(assignment.demand);
                if ($changed) {
                    if ($overflow)
                        throw new RangeError("dwell expiry outside observation range");
                    active.set(assignment.demand, {
                        id: assignment.path,
                        until: $expiry,
                    });
                }
            }
        }
        return { at: n.now, decision };
    });
}
`),
		parse(read("../dist/simulation.js")),
		holes,
	);
	const projection =
		parse(`import { formatDecimal, searchConfigurations, } from "@hobo/economics-calculator";
import { compile } from "./compile.js";
import { evaluate } from "./program.js";
import { appendDigit, dominates, outcome } from "./search.js";
import {Tape} from "./tape.js";
export function project(model, choices) {
    const read = evaluate(model.p.code, choices);
    const scaled = (key) => formatDecimal({ coefficient: read(key), scale: $scale })
        .replace(/0+$/, "")
        .replace(/\\.$/, "");
    return {
        choices,
        expectedMicros: scaled(model.scores.cost),
        worstLatencyMs: scaled(model.scores.latency),
        unavailableBps: $risk,
        reserved: Array.from(model.reserve)
            .filter(([, key]) => $reserved)
            .map(([id]) => id),
        scenarios: model.scenarios.map((s, i) => ({
            event: s.id,
            served: $served,
            latencyMs: scaled(s.delay),
            cashMicros: String(read(model.costs[i] ?? -1n)),
            routes: s.allocations.flatMap((group)=>group
                .filter((a) => $selected)
                .map((a) => ({
                demand: a.demand,
                path: a.path,
                recoveryMs: $recovery,
            }))),
        })),
    };
}
`);
	const implementation = parse(read("../dist/solver.js"));
	for (const [index, part] of projection.statements.entries()) {
		const statement = implementation.statements[index];
		ok(statement);
		bind(part, statement, holes);
	}
	const exponent = holes.get("$scale")?.getText();
	ok(exponent && /^[0-9]$/.test(exponent));
	holes.delete("$scale");
	const values = new Map(
		Object.entries({
			"mass >= rank": "(>= mass rank)",
			"10000 - plan.unavailableBps": "(- 10000 risk)",
			"n.now <= last": "(<= now last)",
			"Math.max(prior.until, d.lockedUntil ?? 0)":
				"(ite (> prior requested) prior requested)",
			'decision.status === "optimal"': "optimal",
			"prior?.id !== assignment.path": "(distinct previous target)",
			"n.now + dwellSeconds > 4294967295": "(> (+ now dwell) 4294967295)",
			"n.now + dwellSeconds": "(+ now dwell)",
			"Number(read(model.scores.risk))": "risk",
			"read(key) > 0n": "(> reserved 0)",
			"read(s.served) === 1n": "(= served 1)",
			"read(a.selected) === 1n": "(= selected 1)",
			"Number(read(a.recovery))": "recovery",
		}),
	);
	const lifecycle = new Map([
		[
			"invalidDwell",
			[
				"!Number.isSafeInteger(dwellSeconds) || dwellSeconds < 0",
				"(or (not safeDwell) (< dwell 0))",
			],
		],
		["stateless", ["!d.writer", "(not writer)"]],
		["purge", ["!stateless.has(id)", "(not (and existsNow stateless))"]],
		[
			"ignorePrior",
			[
				"d.writer || !prior || !d.paths.some((p) => p.id === prior.id)",
				"(or writer (not (and known (not purge))) (not listed))",
			],
		],
		[
			"skipAssignment",
			["!stateless.has(assignment.demand)", "(not (and existsNow stateless))"],
		],
	] as const);
	const compiledLifecycle = Array.from(
		lifecycle,
		([id, [expression, term]]) => {
			const node = holes.get(`$${id}`);
			strictEqual(node?.getText(), expression);
			holes.delete(`$${id}`);
			return `(define-fun ${id} () Bool ${term})`;
		},
	);
	function comparisonArm(name: string) {
		const key = `$${name}`;
		const value = holes.get(key)?.getText();
		ok(value);
		holes.delete(key);
		if (value === "order(a.value, b.value)")
			return "(ite (< x y) (- 1) (ite (> x y) 1 0))";
		ok(["-1", "0", "1"].includes(value));
		return value === "-1" ? "(- 1)" : value;
	}
	const comparator = `(ite missingX (ite missingY ${comparisonArm("bothMissing")} ${comparisonArm("leftMissing")}) (ite missingY ${comparisonArm("rightMissing")} ${comparisonArm("compareLatency")}))`;
	const definitions = [...holes].map(([id, n]) => {
		const expr = values.get(n.getText());
		ok(expr, n.getText());
		const numeric = [
			"$risk",
			"$recovery",
			"$uptime",
			"$lock",
			"$expiry",
		].includes(id);
		const define = (value: string) =>
			`(define-fun impl_${id.slice(1)} () ${numeric ? "Int" : "Bool"} ${value})`;
		return {
			actual: define(expr),
			mutant: define(`${(numeric ? "(+ 1 " : "(not ") + expr})`),
		};
	});
	const proof = read("Simulation.smt2").replace(
		"; compiled",
		definitions.map((x) => x.actual).join("\n"),
	);
	const run = (input: string) =>
		execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
			input,
			encoding: "utf8",
		}).trim();
	strictEqual(run(proof), "sat\nunsat");
	for (const { actual, mutant } of definitions)
		strictEqual(run(proof.replace(actual, mutant)), "sat\nsat", actual);
	console.log(
		"Simulation dwell, percentile crossing and plan projection obligations passed",
	);
	const { terms, baselineGuard } = verifyCompiler();
	function compile(key: string) {
		const expression = terms.get(key);
		ok(expression);
		return expression;
	}
	function project(key: string) {
		const expression = holes.get(`$${key}`);
		ok(expression);
		const term = values.get(expression.getText());
		ok(term);
		return term;
	}
	const outputs = `
(define-fun chosen () Int ${compile("select")})
(define-fun recoveryOk () Int ${compile("recover")})
(define-fun outage () Int ${compile("risk")})
(define-fun availabilityOk () Int ${compile("availability")})
(define-fun displayedRisk () Int ${project("risk")})
(define-fun displayedRecovery () Int ${project("recovery")})
(define-fun includeRoute () Bool ${project("selected")})
(define-fun includeEvent () Bool ${project("served")})`;
	const plan = read("PlanProjection.smt2")
		.replace("@scale", String(10 ** Number(exponent)))
		.replace("; projection", outputs);
	strictEqual(run(plan), "sat\nunsat\nsat\nsat");
	for (const [term, mutation] of [
		["scale () Int 10000", "scale () Int 1000"],
		["(= recoveryOk 1)", "true"],
		["(= selected chosen)", "true"],
		["(div amount factor)", "amount"],
		["(distinct (mod digits 10) 0)", "true"],
		["(<= priorRisk priorMass)", "true"],
	] as const)
		strictEqual(run(plan.replace(term, mutation)).split("\n")[1], "sat", term);
	console.log(
		"Plan projection recovers exact amounts, safe recovery times and one route per served demand",
	);
	const certificate = ts.createSourceFile(
		"certify.mts",
		read("certify.mts"),
		ts.ScriptTarget.ES2022,
		true,
		ts.ScriptKind.TS,
	);
	const certificateHoles = new Map<string, ts.Node>();
	function inspect(node: ts.Node) {
		if (ts.isFunctionDeclaration(node) && node.name?.text === "numeric") {
			ok(ts.isBlock(node.parent));
			const start = node.parent.statements.indexOf(node);
			const point = node.parent.statements[start + 1];
			ok(point);
			bind(
				parse(String.raw`function numeric(value: string) {
 match(value, /^(0|[1-9][0-9]*)(\.[0-9]{0,3}[1-9])?$/);
 const [whole, part = ""] = value.split(".");
 return BigInt(whole ?? "") * $multiplier + BigInt(part.padEnd(4, "0"));
 }
 function point(plan: RoutePlan) {
 ok(Number.isSafeInteger(plan.unavailableBps));
 return {
 cost: numeric(plan.expectedMicros),
 latency: numeric(plan.worstLatencyMs),
 risk: BigInt(plan.unavailableBps),
 };
 }`),
				parse(`${node.getText()}\n${point.getText()}`),
				certificateHoles,
			);
		}
		ts.forEachChild(node, inspect);
	}
	inspect(certificate);
	const multiplier = certificateHoles.get("$multiplier")?.getText();
	ok(multiplier && /^[0-9]+n$/.test(multiplier));
	const trimming = plan
		.slice(
			plan.indexOf("(define-fun keep "),
			plan.indexOf("(define-fun trimmed "),
		)
		.replaceAll("amount", "c")
		.replace("factor", "trimFactor");
	const projectionText =
		decimalTextContext.replace("(= joint (* factor power))", "true") +
		read("ProjectionText.smt2")
			.replace("@exponent", exponent)
			.replace("@trimming", trimming)
			.replace("@multiplier", multiplier.slice(0, -1));
	strictEqual(run(projectionText), `sat\nunsat${"\nsat".repeat(9)}`);
	for (const [from, to] of [
		["(distinct e 0)", "false"],
		["(* consumed 10)", "(* consumed 11)"],
		["(printed (+ split retained)) 46", "(printed (+ split retained)) 48"],
		["(< (+ split i) end)", "(< (+ split i 1) end)"],
		["(* parsedNext 10000)", "(* parsedNext 1000)"],
		["(select reader 0) 0", "(select reader 0) 1"],
		[
			"(- (printed position) 48)",
			"(ite lastWhole (- (printed position) 48) 0)",
		],
		["(=> (< k 4) (= e 0))", "true"],
		["(keep 10000)", "false"],
		["(+ split i)) 48", "(+ split i)) 49"],
	] as const)
		strictEqual(
			run(projectionText.replace(from, to)).split("\n")[1],
			"sat",
			from,
		);
	console.log(
		"Canonical route text restores the exact cost and latency coefficients",
	);
	const history =
		proof.slice(0, proof.indexOf("(assert (and (<= 0 now)")) +
		read("DwellHistory.smt2").replace(
			"; lifecycle",
			compiledLifecycle.join("\n"),
		);
	strictEqual(run(history), "sat\nunsat\nsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(not safeDwell)", "false"],
		["(not writer)", "true"],
		["purge () Bool (not (and existsNow stateless))", "purge () Bool false"],
		["(not listed)", "false"],
		[
			"skipAssignment () Bool (not (and existsNow stateless))",
			"skipAssignment () Bool false",
		],
		["(or (not kept) impl_changed)", "impl_changed"],
		["(ite replace now heldSince)", "now"],
		["(and replace impl_overflow)", "impl_overflow"],
	] as const)
		strictEqual(run(history.replace(from, to)).split("\n")[1], "sat", from);
	const latency =
		proof.slice(0, proof.indexOf("(assert (and (<= 0 now)")) +
		read("LatencyRank.smt2").replace("@comparator", comparator);
	strictEqual(run(latency), "sat\nunsat\nsat\nunsat\nsat\nsat\nsat");
	for (const [from, to, index] of [
		["(ite missingY 0 1)", "(ite missingY 0 0)", 1],
		["(ite missingY (- 1)", "(ite missingY 1", 1],
		["(< x y)", "(> x y)", 1],
		["(>= mass rank)", "(> mass rank)", 3],
		["(>= previousMass rank) below", "(>= previousMass rank) false", 3],
		["(=> hasPrior (<= (order x y outageX outageY) 0))", "true", 3],
		["(ite (le y z outageY outageZ) weight 0)", "weight", 3],
	] as const)
		strictEqual(run(latency.replace(from, to)).split("\n")[index], "sat", from);

	const rankSource = read("BaselineRank.smt2");
	const rankProof = rankSource.replace(
		"@operations",
		verifyInstructions().join("\n"),
	);
	strictEqual(run(rankProof), "sat\nunsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(appendDigit 0 paths firstDigit)", "0"],
		["(appendDigit prefixRank nextWidth nextDigit)", "prefixRank"],
		["(* suffixSize nextWidth)", "suffixSize"],
		["(appendDigit tailRank nextWidth nextDigit)", "tailRank"],
		["(< rank (* (+ choice 1) stride))", "(<= rank (* (+ choice 1) stride))"],
		["(div rank stride)", "(mod rank stride)"],
		["(+ (* digit stride) rest)", "(* digit stride)"],
	] as const)
		strictEqual(run(rankProof.replace(from, to)).split("\n")[1], "sat", from);
	const baselineRank = rankSource.slice(
		rankSource.indexOf("(define-fun encodeFirst"),
		rankSource.indexOf("(define-fun initial"),
	);
	ok(baselineRank.includes("(define-fun winningSlot"));
	console.log(
		"Winning rank recovers the first baseline choice through arbitrary suffix digits",
	);
	const baselineProjection = read("BaselineProjection.smt2")
		.replace("@baseline", baselineGuard)
		.replace("@chosen", compile("select"))
		.replace("@includeRoute", project("selected"))
		.replace("@includeEvent", project("served"));
	strictEqual(run(baselineProjection), "sat\nunsat\nsat\nsat\nsat\nsat");
	for (const [from, to] of [
		[baselineGuard, "false"],
		["(ite required 1 optional)", "optional"],
		[compile("select"), "1"],
		[project("selected"), "false"],
		[project("served"), "false"],
		["(select ids position)", "(select ids 0)"],
		["(ite appendFirst demandKey priorDemand)", "priorDemand"],
		["(ite appendFirst pathKey priorPath)", "pathKey"],
		["(= priorPath picked)", "true"],
		["(= priorDemand demandKey)", "true"],
	] as const)
		strictEqual(
			run(baselineProjection.replace(from, to)).split("\n")[1],
			"sat",
			from,
		);
	console.log(
		"Every admitted baseline projects one demand and its exact selected path per allocation group",
	);
	const traceSource = parse(
		ts.transpileModule(read("prove.mts"), {
			compilerOptions: {
				target: ts.ScriptTarget.ESNext,
				module: ts.ModuleKind.ESNext,
			},
		}).outputText,
	);
	const verifyTrace = traceSource.statements.find(
		(n) => ts.isFunctionDeclaration(n) && n.name?.text === "verifyTrace",
	);
	ok(verifyTrace);
	bind(
		parse(`function verifyTrace(snapshots,dwell){
const trace=simulate(snapshots,dwell);
strictEqual(trace.length,snapshots.length);
let checks=0;
for(const [i,s] of snapshots.entries()){
 const output=trace[i];ok(output);strictEqual(output.at,s.now);
 const replay=structuredClone(s);
 for(const d of replay.demands){
 if(d.writer)continue;
 let last;
 let since=0;
 for(let j=i-1;j>=0;j--){
 const past=snapshots[j]?.demands.find((x)=>x.id===d.id);
 if(!past||past.writer)break;
 const step=trace[j];ok(step);
 if(step.decision.status!=="optimal")continue;
 const path=step.decision.plan.scenarios[0]?.routes.find((r)=>r.demand===d.id)?.path;
 ok(path);
 if(last!==undefined&&path!==last)break;
 last=path;
 since=step.at;
 }
 if(last!==undefined&&d.paths.some((p)=>p.id===last)){
 d.incumbent=last;
 d.lockedUntil=Math.max(d.lockedUntil??0,since+dwell);
 }
 }
 checks+=verify(replay,output.decision);
}
return checks;
}`),
		parse(verifyTrace.getText()),
		new Map(),
	);
	const allocation = baselineProjection
		.slice(0, baselineProjection.indexOf("(check-sat)"))
		.replace("(set-logic ALL)", "");
	const names = new Set(
		Array.from(
			allocation.matchAll(/\((?:declare-const|define-fun) (\w+)\b/g),
			(m) => m[1],
		),
	);
	const dwellReplay = [
		history
			.slice(0, history.indexOf("(check-sat)"))
			.replace("QF_AUFLIA", "ALL"),
		allocation.replace(/\b\w+\b/g, (x) => (names.has(x) ? `base_${x}` : x)),
		read("DwellReplay.smt2"),
	].join("\n");
	strictEqual(run(dwellReplay), `sat\nunsat${"\nsat".repeat(7)}`);
	for (const [from, to] of [
		["(or (not existsNow) writer)", "writer"],
		["(or (not existsNow) writer)", "(not existsNow)"],
		["(and optimal foundLater", "(and foundLater"],
		["(distinct target laterPath)", "false"],
		["(ite take now laterSince)", "laterSince"],
		["(ite keepScanning heldSince earliest)", "earliest"],
		[
			"(and existsNow (not writer) known listed)",
			"(and existsNow known listed)",
		],
		["(ite (> requested replayExpiry) requested replayExpiry)", "replayExpiry"],
		["(= assigned (= base_routeCount 1))", "true"],
		["(= target base_plannedPath)", "true"],
	] as const)
		strictEqual(run(dwellReplay.replace(from, to)).split("\n")[1], "sat", from);
	console.log(
		"Backward certificate scans recover forward dwell state and locks for every snapshot prefix",
	);
	verified = Object.freeze({ baselineRank, baselineProjection });
	return verified;
}
