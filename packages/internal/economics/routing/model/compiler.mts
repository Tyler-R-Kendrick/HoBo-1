import { deepStrictEqual, ok } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { admissionProof } from "./eligibility.mts";
import { semantics } from "./instructions.mts";
import { bind, parse, read } from "./syntax.mts";

let verified:
	| (() => {
			declarations: string;
			baselineGuard: string;
			terms: Map<string, string>;
	  })
	| undefined;
export function verifyCompiler() {
	if (verified) return verified();
	const holes = new Map<string, ts.Node>();
	bind(
		parse(`import { parseNetwork } from "./_generated/cue/data_models/parse.js";
import { Program } from "./program.js";
import { mayPromote } from "./recovery.js";
import { Tape } from "./tape.js";
function unique(ids) {
    if ($duplicate)
        throw new RangeError("duplicate routing identifier");
}
function parseResourceIndex(n) {
    const resources = new Map(n.resources.map((r) => [r.id, r]));
    unique(n.resources.map((r) => r.id));
    unique(n.demands.map((d) => d.id));
    unique(n.events.map((e) => e.id));
    if ($baseline)
        throw new RangeError("expected a required baseline and normalized event probabilities");
    const domains = new Set();
    for (const r of n.resources)
        for (const domain of r.domains)
            domains.add(domain);
    for (const e of n.events)
        for (const domain of e.failed ?? [])
            if ($domain)
                throw new RangeError("unknown failure domain");
    function get(id) {
        const r = resources.get(id);
        if ($resource)
            throw new RangeError("unknown resource");
        return r;
    }
    for (const d of n.demands) {
        unique(d.paths.map((path) => path.id));
        if ($incumbent)
            throw new RangeError("unknown incumbent");
        if ($writer)
            throw new RangeError("writer requires quorum and prior epoch");
        const members = new Set(d.paths[0].voters);
        for (const path of d.paths) {
            let at = d.source;
            for (const id of path.hops) {
                const r = get(id);
                if ($connected)
                    throw new RangeError("disconnected path");
                at = r.to;
            }
            const voters = path.voters ?? [];
            unique(voters);
            for (const id of voters)
                get(id);
            if ($minority)
                throw new RangeError("writer requires strict majority");
            if ($membership)
                throw new RangeError("inconsistent writer membership");
        }
    }
    unique(n.demands.flatMap((d) => (d.writer ? [d.writer] : [])));
    return get;
}
function live(r, event) {
    return $live;
}
export function compile(input) {
    const n = parseNetwork(input), get = parseResourceIndex(n);
    const p = new Program(), lit = (x) => p.literal(x);
    const checks = new Tape();
    let valid = lit(1);
    const requireRule = (rule, term) => {
        checks.push({rule,term,reported:false});
        valid = p.times(valid,term);
    };
    const reserve = new Map(n.resources.map((r) => [r.id, lit(0)]));
    const base = new Map();
    const stale = n.resources
        .filter((r) => $stale)
        .map((r) => r.id);
    const scenarios = n.events.map((event, index) => {
        const load = new Map(n.resources.map((r) => [r.id, lit(0)]));
        const served = event.required ? lit(1) : p.input(2);
        const moves = [];
        const allocations = n.demands.map((d) => {
            const pick = p.input(d.paths.length);
            if (!index)
                base.set(d.id, pick);
            const initial = base.get(d.id);
            if (initial === undefined)
                throw new Error("missing baseline");
            const moved = index
                ? $change
                : d.incumbent
                    ? $switch
                    : lit(0);
            moves.push($move);
            return d.paths.map((path, i) => {
                const selected = $select;
                const hops = path.hops.map(get), voters = (path.voters ?? []).map(get);
                const allowed = (r) => n.regions.includes(r.region);
                const old = d.paths.find((x) => x.id === d.incumbent);
                const locked = $locked;
                const votes = voters.filter((r) => live(r, event)).length;
                const eligible = $eligible;
                requireRule({kind:"eligibility",event:event.id,demand:d.id,path:path.id}, $admission);
                for (const group of [hops,voters]) for (const r of group)
                    reserve.set(r.id, $reserve);
                for (const r of hops)
                    load.set(r.id, $load);
                const recovery = p.plus(lit(event.detectionMs),p.sum(hops.map((r)=>lit(r.recoveryMs))));
                requireRule({kind:"recovery",event:event.id,demand:d.id,path:path.id}, $recover);
                return {
                    selected,
                    demand: d.id,
                    path: path.id,
                    hops,
                    deadline: d.maxLatencyMs,
                    recovery,
                };
            });
        });
        const charges = n.resources.map((r) => {
            const units = load.get(r.id) ?? lit(0);
            requireRule({kind:"capacity",event:event.id,resource:r.id}, $capacity);
            return $charge;
        });
        let delay = lit(0);
        for (const group of allocations) for (const a of group) {
            const pathDelay = p.sum(a.hops.map((r) => $hop));
const latency = $latency;
            requireRule({kind:"latency",event:event.id,demand:a.demand,path:a.path}, $deadline);
            delay = $maximum;
        }
        return {
            id: event.id,
            weight: lit(event.probabilityBps),
            served,
            allocations,
            delay,
            cash: p.plus(p.sum(charges), p.sum(moves)),
        };
    });
    const fixed = p.sum(n.resources.map((r) => $fixed));
    const costs = scenarios.map((s) => $scenario);
    for (const [scenario,cost] of costs.entries())
        requireRule({kind:"budget",scenario}, $budget);
    const risk = p.sum(scenarios.map((s) => $risk));
    requireRule({kind:"availability"}, $availability);
    const latency = scenarios.reduce((v, s) => $peak, lit(0));
    const cost = p.sum(scenarios.map((s) => $expected));
    const scores = { cost, latency, risk };

    return {
        p,
        checks,
        valid,
        scores,
        scenarios,
        costs,
        stale,
        reserve,
        objective: n.objective,
        limit: n.limit,
    };
}
`),
		parse(read("../dist/compile.js")),
		holes,
	);
	const names = new Map(
		Object.entries({
			"r.observedAt": "observed",
			"n.now": "now",
			"n.maxAge": "age",
			initial: "initial",
			pick: "pick",
			"d.paths.findIndex((x) => x.id === d.incumbent)": "incumbent",
			served: "served",
			"s.served": "served",
			moved: "moved",
			"d.movementMicros ?? 0": "fee",
			i: "position",
			selected: "chosen",
			"a.selected": "chosen",
			eligible: "eligible",
			"reserve.get(r.id) ?? lit(0)": "reserved",
			"load.get(r.id) ?? lit(0)": "load",
			"d.units": "amount",
			recovery: "recovery",
			"n.rtoMs": "rto",
			units: "load",
			"r.capacity": "capacity",
			"event.capacityBps ?? 10000": "derating",
			"r.unitMicros": "rate",
			"r.latencyMs": "baseDelay",
			"r.queueMsPerUnit ?? 0": "queue",
			pathDelay: "pathDelay",
			"event.latencyBps ?? 10000": "slowdown",
			latency: "latency",
			"a.deadline": "deadline",
			delay: "delay",
			"r.fixedMicros": "rent",
			"s.cash": "cash",
			fixed: "fixed",
			cost: "bill",
			"n.budgetMicros": "budget",
			"s.weight": "weight",
			risk: "risk",
			"n.availabilityBps": "availability",
			v: "peak",
			"s.delay": "delay",
		}),
	);
	const binary = new Map([
		["||", "or"],
		["-", "-"],
		[">", ">"],
	]);
	const ops = new Map(Object.entries(semantics));
	function emit(n: ts.Node): string {
		const key = n.getText();
		const name = names.get(key);
		if (name) return name;
		if (ts.isNumericLiteral(n) && /^[0-9]+$/.test(key)) return key;
		if (ts.isBinaryExpression(n)) {
			const op = binary.get(n.operatorToken.getText());
			ok(op, key);
			return `(${op} ${emit(n.left)} ${emit(n.right)})`;
		}
		ok(ts.isCallExpression(n), key);
		const [a, b] = n.arguments;
		ok(a);
		const op = n.expression.getText();
		if (op === "lit" || op === "p.not" || op === "p.all") {
			deepStrictEqual(n.arguments.length, 1);
			if (op === "lit") return emit(a);
			if (op === "p.not") return `(ite (= ${emit(a)} 0) 1 0)`;
			ok(ts.isArrayLiteralExpression(a));
			return `(* 1 ${a.elements.map(emit).join(" ")})`;
		}
		ok(b && n.arguments.length === 2 && op.startsWith("p."));
		const meaning = ops.get(op.slice(2));
		ok(meaning, key);
		return `(let ((a ${emit(a)})(b ${emit(b)})) ${meaning})`;
	}

	const obligations = {
		stale: "(not (and (<= observed now) (<= now (+ observed age))))",
		change: "(ite (= pick initial) 0 1)",
		switch: "(ite (= incumbent pick) 0 1)",
		move: "(ite (and (= served 1) (= moved 1)) fee 0)",
		select: "(ite (and (= served 1) (= position pick)) 1 0)",
		admission: "(ite (and (= chosen 1) (= eligible 0)) 0 1)",
		reserve: "(ite (or (= chosen 1) (= reserved 1)) 1 0)",
		load: "(ite (= chosen 1) (+ load amount) load)",
		recover: "(ite (or (= chosen 0) (<= recovery rto)) 1 0)",
		capacity: "(ite (<= (* 10000 load) (* derating capacity)) 1 0)",
		charge: "(* rate load)",
		hop: "(+ (* queue load) baseDelay)",
		latency: "(ite (= chosen 1) (* slowdown pathDelay) 0)",
		deadline: "(ite (<= latency (* 10000 deadline)) 1 0)",
		maximum: "(ite (>= delay latency) delay latency)",
		fixed: "(ite (= reserved 1) rent 0)",
		scenario: "(+ fixed cash)",
		budget: "(ite (<= bill budget) 1 0)",
		risk: "(ite (= served 1) 0 weight)",
		availability: "(ite (<= (+ risk availability) 10000) 1 0)",
		peak: "(ite (>= peak delay) peak delay)",
		expected: "(+ (* fixed weight) (* weight cash))",
	};
	const lines = ["(set-logic ALL)"];
	for (const x of new Set(names.values())) {
		lines.push(`(declare-const ${x} Int)(assert (>= ${x} 0))`);
	}
	for (const x of ["served", "moved", "chosen", "eligible", "reserved"]) {
		lines.push(`(assert (<= ${x} 1))`);
	}
	const declarations = lines.join("\n");
	const terms = new Map<string, string>();
	const answers: string[] = [];
	for (const [id, spec] of Object.entries(obligations)) {
		const node = holes.get(`$${id}`);
		ok(node, id);
		holes.delete(`$${id}`);
		const term = emit(node);
		terms.set(id, term);
		lines.push(
			`(define-fun term_${id} () ${id === "stale" ? "Bool" : "Int"} ${term})`,
		);
		const mutant = id === "stale" ? `(not ${term})` : `(+ 1 ${term})`;
		lines.push(`(push)(assert (distinct ${term} ${spec}))(check-sat)(pop)
(push)(assert (distinct ${mutant} ${spec}))(check-sat)(pop)`);
		answers.push("unsat", "sat");
	}
	const baselineGuard = admissionProof(holes, terms.get("admission"));
	deepStrictEqual(holes.size, 0);
	const collections = read("Collections.smt2");
	lines.push("(push)", collections, "(pop)");
	answers.push("sat", "unsat");
	for (const term of [
		"term_select",
		"term_load",
		"term_reserve",
		"term_expected",
		"term_risk",
		"term_peak",
		"term_maximum",
	]) {
		lines.push("(push)", collections.replace(term, `(+ 1 ${term})`), "(pop)");
		answers.push("sat", "sat");
	}
	const hops = read("HopFold.smt2");
	function checkHops(proof: string, usage: string, delay: string) {
		lines.push(
			"(push)",
			proof.replaceAll(
				"(check-sat)",
				"(check-sat-using (then (using-params simplify :som true) solve-eqs smt))",
			),
			"(pop)",
		);
		answers.push("sat", usage, delay);
	}
	checkHops(hops, "unsat", "unsat");
	answers.push("sat", "sat", "sat");
	const prefix = hops.slice(0, hops.indexOf("(push)(assert"));
	for (const term of ["term_load", "term_reserve", "term_charge"])
		checkHops(prefix.replace(term, `(+ 1 ${term})`), "sat", "unsat");
	for (const term of [
		"term_hop",
		"term_latency",
		"term_deadline",
		"term_recover",
	])
		checkHops(prefix.replace(term, `(+ 1 ${term})`), "unsat", "sat");
	const result = execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:60"], {
		encoding: "utf8",
		input: lines.join("\n"),
	});
	deepStrictEqual(result.trim().split(/\s+/), answers);
	const selection = terms.get("select");
	ok(selection);
	const grouped = read("GroupedFolds.smt2").replace("@selected", selection);
	function checkGroups(input: string) {
		return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
			input,
			encoding: "utf8",
		}).trim();
	}
	deepStrictEqual(checkGroups(grouped), "sat\nunsat\nunsat\nsat\nsat\nsat");
	for (const [from, to] of [
		[selection, "served"],
		["(= selected 1)", "(= selected 0)"],
		["(store assignments slot position)", "(store assignments slot 0)"],
		["(store owners slot demands)", "(store owners slot 0)"],
		["(+ emitted (prefix position))", "emitted"],
		["(+ slot (ite visible 1 0))", "(+ slot 1)"],
	] as const)
		deepStrictEqual(
			checkGroups(grouped.replace(from, to)).split("\n")[2],
			"sat",
			from,
		);
	for (const [from, to] of [
		["(+ emitted (prefix width))", "(+ emitted width)"],
		["(* valid term)", "term"],
		["(+ detection (+ elapsed hop))", "(+ elapsed hop)"],
		["(+ charges (+ moves move))", "(+ moves move)"],
		["(peak (peak reserved viaHop) viaVoter)", "(peak reserved viaHop)"],
	] as const)
		deepStrictEqual(
			checkGroups(grouped.replace(from, to)).split("\n")[1],
			"sat",
			from,
		);
	console.log(
		"Demand groups preserve projection bounds, reservation, timing, charge and validity folds",
	);

	verified = () => ({ declarations, baselineGuard, terms: new Map(terms) });
	return verified();
}
