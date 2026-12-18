import "./move-parser.mts";
import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "../../calculator/model/bind.mts";

const read = (file: string) =>
	readFileSync(new URL(file, import.meta.url), "utf8");
const holes = new Map<string, ts.Node>();
bind(
	parse(`import { parseNetwork, route } from "@hobo/economics-routing";
import { netOfferMicros } from "./budget-target.js";
export { parseNetwork, pathsBetween, quoteNetwork, route, simulate, summarize, } from "@hobo/economics-routing";
function single(network) {
    const n = parseNetwork(network);
    if (n.demands.length !== 1)
        throw new RangeError("expected one service");
    for (const p of n.demands[0].paths)
        if (p.hops.at(-1) !== p.id)
            throw new RangeError("path must end at its named backend");
    return n;
}
export function selectNetworkTarget(network, offers) {
    const n = single(network), demand = n.demands[0];
    if (demand.writer)
        throw new RangeError("use a fenced fleet decision for writes");
    const prices = new Map();
    for (const path of demand.paths) {
        const offer = offers.get(path.id);
        if (!offer)
            throw new RangeError("missing backend offer");
        prices.set(path.id, {
            cost: String(netOfferMicros(offer)),
            healthy: offer.healthy,
        });
    }
    const priced = parseNetwork({
        ...n,
        resources: n.resources.map((r) => {
            const p = prices.get(r.id);
            return p
                ? { ...r, fixedMicros: p.cost, healthy: $healthy }
                : r;
        }),
    });
    const decision = route(priced);
    if (decision.status !== "optimal")
        return { decision, selected: undefined, contingencies: undefined };
    const contingencies = decision.plan.scenarios.map((e) => {
        const path = e.routes[0]?.path;
        return {
            event: e.event,
            offer: path === undefined ? undefined : offers.get(path),
        };
    });
    return { decision, selected: contingencies[0]?.offer, contingencies };
}
export function admitFleetTransition(network, decision) {
    const n = single(network);
    const d = n.demands[0];
    if ($action)
        return false;
    if ($time ||
        $noTarget ||
        !decision.candidates.some((c) => $candidate))
        return false;
    const current = "writer" in decision ? decision.writer : decision.active;
    if ($current)
        return false;
    if ("writer" in decision) {
        if ($writer)
            return false;
 const loss=decision.lossWindowMs ?? 0; if($unsafeLoss)return false;
        const path = d.paths.find((p) => p.id === decision.target);
        if ($noPath ||
            $epoch ||
            $noLag ||
            $lag)
            return false;
    }
    else if (d.writer)
        return false;
    const result = route(n);
    return ($exact);
}
`),
	parse(read("../dist/network.js")),
	holes,
);
bind(
	parse(`export class BudgetRouterError extends Error {
    _tag = "BudgetRouterError";
    reason;
    constructor(input) {
        super(input.message);
        this.name = this._tag;
        this.reason = input.reason;
    }
}
export function selectBudgetTarget(input) {
    requireMicros(input.budgetCeilingMicros, "budgetCeilingMicros");
    const minSavings = input.minSavingsToSwitchMicros ?? 0;
    requireMicros(minSavings, "minSavingsToSwitchMicros");
    const prices = new Map(input.offers.map((offer) => [offer, netOfferMicros(offer)]));
    const healthy = input.offers.filter((offer) => offer.healthy);
    const scored = healthy
        .map((offer) => {
        const netCostMicros = prices.get(offer);
        if (netCostMicros === undefined)
            throw new RangeError("unpriced offer");
        return { offer, netCostMicros };
    })
        .filter((entry) => $eligible)
        .sort((left, right) => {
        if (left.netCostMicros !== right.netCostMicros) {
            return $order;
        }
        return ($tie);
    });
    const best = scored[0];
    if (best === undefined) {
        if (healthy.length === 0) {
            throw new BudgetRouterError({
                reason: "no-healthy-offers",
                message: "No hosting offer is healthy",
            });
        }
        throw new BudgetRouterError({
            reason: "budget-exhausted",
            message: "Every healthy hosting offer exceeds the budget ceiling",
        });
    }
    const incumbent = input.incumbent !== undefined
        ? scored.find((entry) => entry.offer.target === input.incumbent)
        : undefined;
    if (incumbent !== undefined &&
        incumbent.offer.target !== best.offer.target &&
        $retain) {
        return {
            selected: incumbent.offer,
            fallback: best.offer,
            netCostMicros: incumbent.netCostMicros,
            reason: "incumbent-held-hysteresis",
        };
    }
    const fallback = scored[1];
    return {
        selected: best.offer,
        fallback: fallback?.offer,
        netCostMicros: best.netCostMicros,
        reason: best.offer.remainingCreditsMicros > 0
            ? "credits-preferred"
            : "lowest-cost-within-budget",
    };
}
function requireMicros(value, field) {
    if (!Number.isSafeInteger(value) || value < 0)
        throw new TypeError(\`\${field} must be a non-negative safe integer in micros\`);
}
export function netOfferMicros(offer) {
    if (offer.target === null ||
        typeof offer.target !== "object" ||
        Array.isArray(offer.target))
        throw new TypeError("budget offer requires its target object");
    requireMicros(offer.estimatedMonthlyCostMicros, "estimatedMonthlyCostMicros");
    requireMicros(offer.remainingCreditsMicros, "remainingCreditsMicros");
    return $net;
}
`),
	parse(read("../dist/budget-target.js")),
	holes,
);
const names = new Map(
	Object.entries({
		"r.healthy": "resource",
		"p.healthy": "provider",
		'decision.action !== "switch"': "(not switching)",
		'decision.action !== "failover"': "(not failover)",
		"Number.isSafeInteger(decision.decidedAtMs)": "safeTime",
		"decision.decidedAtMs": "at",
		"BigInt(decision.decidedAtMs)": "at",
		"1000n": "1000",
		"BigInt(n.now)": "tick",
		"0": "0",
		"Number.isSafeInteger(loss)": "safeLoss",
		"n.now": "tick",
		"c.backend === decision.target": "matching",
		"c.eligible === true": "eligible",
		'"writer" in decision': "fenced",
		'"lagMs" in c': "measuredLagPresent",
		"Number.isSafeInteger(decision.lossWindowMs)": "reportedLossSafe",
		"c.lagMs === decision.lossWindowMs": "(= measuredLag loss)",
		current: "present",
		"current !== d.incumbent": "(not incumbent)",
		"current === decision.target": "unchanged",
		"d.writer": "writer",
		"d.epoch !== decision.epoch":
			"(or (not epochPresent) (distinct epoch reported))",
		"decision.epoch": "reported",
		"decision.target": "targetPresent",
		path: "pathPresent",
		"path.lagMs === undefined": "(not lagPresent)",
		"path.epoch": "pathEpoch",
		"path.lagMs": "lag",
		loss: "loss",
		'result.status === "optimal"': "optimal",
		"result.plan.scenarios[0]?.routes[0]?.path === decision.target": "same",
		"offer.estimatedMonthlyCostMicros": "cost",
		"offer.remainingCreditsMicros": "credits",
		"entry.netCostMicros": "impl_net",
		"input.budgetCeilingMicros": "ceiling",
		"left.netCostMicros": "first",
		"right.netCostMicros": "second",
		"right.offer.remainingCreditsMicros": "rightCredit",
		"left.offer.remainingCreditsMicros": "leftCredit",
		"incumbent.netCostMicros": "first",
		"best.netCostMicros": "second",
		minSavings: "minimum",
		"1": "1",
	}),
);
const ops = new Map(
	Object.entries({
		"/": "div",
		"&&": "and",
		"||": "or",
		"!==": "distinct",
		"<=": "<=",
		"<": "<",
		"+": "+",
		"-": "-",
	}),
);
function emit(n: ts.Node): string {
	const atom = names.get(n.getText());
	if (atom) return atom;
	if (ts.isParenthesizedExpression(n)) return emit(n.expression);
	if (
		ts.isPrefixUnaryExpression(n) &&
		n.operator === ts.SyntaxKind.ExclamationToken
	)
		return `(not ${emit(n.operand)})`;
	if (ts.isCallExpression(n)) {
		const [zero, diff] = n.arguments;
		ok(
			n.expression.getText() === "Math.max" &&
				zero?.getText() === "0" &&
				diff &&
				n.arguments.length === 2,
		);
		const term = emit(diff);
		return `(ite (< ${term} 0) 0 ${term})`;
	}
	ok(ts.isBinaryExpression(n), n.getText());
	const op = ops.get(n.operatorToken.getText());
	ok(op);
	return `(${op} ${emit(n.left)} ${emit(n.right)})`;
}
const definitions = [...holes].reverse().map(([name, node]) => {
	const integer = ["$net", "$order", "$tie"].includes(name);
	const term =
		name === "$epoch"
			? `(or (not successorPresent) ${emit(node)})`
			: emit(node);
	const define = (v: string) =>
		`(define-fun impl_${name.slice(1)} () ${integer ? "Int" : "Bool"} ${v})`;
	return {
		actual: define(term),
		bad: define(`${(integer ? "(+ 1 " : "(not ") + term})`),
	};
});
const proof = read("Admission.smt2").replace(
	"; guards",
	definitions.map((d) => d.actual).join("\n"),
);
export const admissionContext = proof.split("(define-fun preferred")[0];
ok(admissionContext?.includes("(define-fun admission"));
const run = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(run(proof), "sat\nunsat");
for (const { actual, bad } of definitions)
	strictEqual(run(proof.replace(actual, bad)), "sat\nsat", actual);
console.log("Fleet admission and budget comparison obligations passed");
const scan = `${admissionContext}\n${read("FleetScan.smt2")}`;
strictEqual(run(scan), "sat\nunsat\nsat\nsat\nunsat\nunsat\nsat\nsat");
for (const [from, to] of [
	["(or priorMatch impl_candidate)", "impl_candidate"],
	["(and measuredLagPresent reportedLossSafe)", "measuredLagPresent"],
	["(and measuredLagPresent reportedLossSafe)", "reportedLossSafe"],
	["(= measuredLag loss)", "true"],
	["(ite priorFound firstIndex index)", "index"],
	["(or priorFound hit)", "hit"],
	["(=> hit (not priorFound))", "true"],
] as const)
	strictEqual(run(scan.replace(from, to)).split("\n")[1], "sat", from);
const budget = read("BudgetOrder.smt2").replace(
	/@(\w+)/g,
	(_, name: string) => {
		const node = holes.get(`$${name}`);
		ok(node, name);
		return emit(node);
	},
);
strictEqual(run(budget), "sat\nunsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(- rightCredit leftCredit)", "(- leftCredit rightCredit)"],
	["(- first second)", "(- second first)"],
	["(keep b a savings)", "(keep a b savings)"],
	["(ite retain b a)", "a"],
	["(<= impl_net ceiling)", "(< impl_net ceiling)"],
] as const)
	strictEqual(run(budget.replace(from, to)).split("\n")[1], "sat", from);
