import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { type Check, compile } from "../dist/compile.js";
import type { RoutePlan } from "../dist/index.js";
import {
	type Network,
	parseNetwork,
	type Resource,
	route,
	summarize,
} from "../dist/index.js";
import { evaluate, interpret } from "../dist/program.js";
import { Tape } from "../dist/tape.js";
import { verifyNetworkParser } from "./check-parser.mts";
import { verifySimulation } from "./check-simulation.mts";
import { verifyCompiler } from "./compiler.mts";
import { verifyComposition } from "./compose.mts";
import { verifyExpansion } from "./expansion.mts";
import { verifyFrontier } from "./frontier.mts";
import { verifyRegisters } from "./induct.mts";
import { semantics, verifyInstructions } from "./instructions.mts";

const sum = (terms: string[]) => `(+ 0 ${terms.join(" ")})`;
const and = (terms: string[]) => `(and true ${terms.join(" ")})`;
const or = (terms: string[]) => `(or false ${terms.join(" ")})`;
const when = (condition: string, value: string | number) =>
	`(ite ${condition} ${value} 0)`;

export function verify(input: Network, supplied?: ReturnType<typeof route>) {
	verifyInstructions();
	verifyRegisters();
	verifyFrontier();
	verifyCompiler();
	verifyExpansion();
	verifyComposition();
	verifySimulation();
	verifyNetworkParser();
	const n = parseNetwork(input);
	const report = supplied === undefined ? route(n) : supplied;
	const checks = certifyReport(n, report);
	if (supplied !== undefined)
		deepStrictEqual(
			supplied,
			route(n),
			"routing result differs from executable",
		);
	return checks;
}
function certifyReport(n: Network, report: ReturnType<typeof route>) {
	const model = compile(n);
	const stale = n.resources
		.filter((r) => r.observedAt > n.now || r.observedAt + n.maxAge < n.now)
		.map((r) => r.id);
	deepStrictEqual(model.stale, stale);
	if (stale.length) {
		deepStrictEqual(report, { status: "unknown", stale });
		return 0;
	}
	const lines = [
		"(set-logic QF_NIA)",
		"(define-fun max2 ((x Int)(y Int)) Int (ite (< x y) y x))",
	];
	const answers: string[] = [];
	function check(predicate: string, answer: "sat" | "unsat") {
		lines.push(`(push)(assert ${predicate})(check-sat)(pop)`);
		answers.push(answer);
	}
	let serial = 0;
	function define(expr: string) {
		const id = `t${serial++}`;
		lines.push(`(define-fun ${id} () Int ${expr})`);
		return id;
	}
	let slot = 0n;
	let count = 1n,
		rank = "0";
	function variable(width: number) {
		strictEqual(model.p.widths.get(slot), width);
		const id = `x${slot++}`;
		lines.push(
			`(declare-const ${id} Int)(assert (and (>= ${id} 0) (< ${id} ${width})))`,
		);
		count = count > BigInt(n.limit) ? count : count * BigInt(width);
		rank = define(`(+ (* ${rank} ${width}) ${id})`);
		return id;
	}
	const guard: string[] = [];
	const active = new Map(n.resources.map((r) => [r.id, [] as string[]]));
	const baseline = new Map<string, string>();
	const events = n.events.map((event, k) => {
		const serve = event.required ? "true" : `(= ${variable(2)} 1)`;
		const available = (r: Resource) =>
			r.healthy && !event.failed?.some((f) => r.domains.includes(f));
		const selections = n.demands.flatMap((d) => {
			const choice = variable(d.paths.length);
			if (!k) baseline.set(d.id, choice);
			const paths = d.paths.map((path, i) => {
				const selected = and([serve, `(= ${choice} ${i})`]);
				const members = n.resources.filter((r) => path.voters?.includes(r.id));
				const hops = path.hops.map((id) => {
					const r = n.resources.find((r) => r.id === id);
					ok(r);
					return r;
				});
				for (const r of [...members, ...hops]) active.get(r.id)?.push(selected);
				const recovery =
					BigInt(event.detectionMs) +
					hops.reduce((v, r) => v + BigInt(r.recoveryMs), 0n);
				const incumbent = d.paths.find((x) => x.id === d.incumbent);
				const held =
					(!k || d.writer) &&
					incumbent &&
					(d.lockedUntil ?? 0) > n.now &&
					n.resources
						.filter((r) => incumbent.hops.includes(r.id))
						.every(available);
				if (
					hops.some((r) => !available(r)) ||
					[...hops, ...members].some((r) => !n.regions.includes(r.region)) ||
					members.filter(available).length < (d.quorum ?? 0) ||
					recovery > n.rtoMs ||
					(held && d.incumbent !== path.id) ||
					(d.writer &&
						(!path.fenced ||
							path.lagMs === undefined ||
							path.lagMs > n.rpoMs ||
							(path.epoch ?? 0) <= (d.epoch ?? 0)))
				)
					guard.push(`(not ${selected})`);
				const changed = k
					? `(distinct ${choice} ${baseline.get(d.id)})`
					: String(!!d.incumbent && d.incumbent !== path.id);
				return {
					selected,
					demand: d.id,
					path: path.id,
					recovery,
					hops,
					units: d.units,
					limit: d.maxLatencyMs,
					move: when(and([selected, changed]), d.movementMicros ?? 0),
				};
			});
			return paths;
		});
		const load = new Map(
			n.resources.map((r) => {
				const amount = define(
					sum(
						selections.map((s) =>
							when(
								s.selected,
								String(
									BigInt(s.units) *
										BigInt(s.hops.filter((h) => h === r).length),
								),
							),
						),
					),
				);
				guard.push(
					`(<= ${amount} ${(BigInt(r.capacity) * BigInt(event.capacityBps ?? 10000)) / 10000n})`,
				);
				return [r.id, amount];
			}),
		);
		const delays = selections.map((s) => {
			const latency = define(
				when(
					s.selected,
					`(* ${event.latencyBps ?? 10000} ${sum(s.hops.map((h) => `(+ ${h.latencyMs} (* ${h.queueMsPerUnit ?? 0} ${load.get(h.id)}))`))})`,
				),
			);
			guard.push(`(<= ${latency} ${BigInt(s.limit) * 10000n})`);
			return latency;
		});
		return {
			serve,
			selections,
			weight: event.probabilityBps,
			loss: when(`(not ${serve})`, event.probabilityBps),
			delay: delays.reduce((a, b) => `(max2 ${a} ${b})`, "0"),
			usage: sum([
				...selections.map((s) => s.move),
				...n.resources.map((r) => `(* ${r.unitMicros} ${load.get(r.id)})`),
			]),
		};
	});
	strictEqual(slot, model.p.widths.length);
	const fixed = define(
		sum(
			n.resources.map((r) => when(or(active.get(r.id) ?? []), r.fixedMicros)),
		),
	);
	const totals = events.map((e) => define(`(+ ${fixed} ${e.usage})`));
	const risk = define(sum(events.map((e) => e.loss)));
	const scores = {
		cost: define(sum(events.map((e, i) => `(* ${e.weight} ${totals[i]})`))),
		latency: define(events.reduce((a, b) => `(max2 ${a} ${b.delay})`, "0")),
		risk,
	};
	guard.push(
		`(>= (- 10000 ${risk}) ${n.availabilityBps})`,
		...totals.map((v) => `(<= ${v} ${BigInt(n.budgetMicros)})`),
	);
	const apply = (op: keyof typeof semantics) => (a: string, b: string) =>
		define(`(let ((a ${a})(b ${b})) ${semantics[op]})`);
	const reg = interpret<string>(model.p.code, {
		literal: String,
		input: (index, width) => {
			strictEqual(width, model.p.widths.get(index));
			return `x${index}`;
		},
		plus: apply("plus"),
		times: apply("times"),
		within: apply("within"),
		equal: apply("equal"),
		peak: apply("peak"),
	});
	const axes = ["cost", "latency", "risk"] as const;
	strictEqual(model.scenarios.length, events.length);
	strictEqual(model.costs.length, events.length);
	deepStrictEqual([...model.reserve.keys()], [...active.keys()]);
	const allocations = model.scenarios.flatMap((s, k) => {
		const e = events[k];
		ok(e);
		strictEqual(s.id, n.events[k]?.id);
		strictEqual(s.allocations.length, n.demands.length);
		const rows = s.allocations.flat();
		strictEqual(rows.length, e.selections.length);
		return [
			`(distinct ${reg(s.served)} ${when(e.serve, 1)})`,
			...rows.flatMap((a, i) => {
				const p = e.selections[i];
				ok(p);
				strictEqual(a.demand, p.demand);
				strictEqual(a.path, p.path);
				return [
					`(distinct ${reg(a.selected)} ${when(p.selected, 1)})`,
					`(distinct ${reg(a.recovery)} ${p.recovery})`,
				];
			}),
		];
	});
	check("true", "sat");
	check(
		or([
			`(distinct ${and(guard)} (= ${reg(model.valid)} 1))`,
			...allocations,
			...axes.map((a) => `(distinct ${reg(model.scores[a])} ${scores[a]})`),
			...model.costs.map((v, i) => `(distinct ${reg(v)} ${totals[i]})`),
			...model.scenarios.map(
				(s, i) => `(distinct ${reg(s.delay)} ${events[i]?.delay})`,
			),
			...Array.from(
				model.reserve,
				([id, v]) => `(distinct (= ${reg(v)} 1) ${or(active.get(id) ?? [])})`,
			),
		]),
		"unsat",
	);
	const complete = count <= BigInt(n.limit);
	lines.push(`(assert (< ${rank} ${n.limit}))`);
	if (!report.plan) {
		const visits = complete ? Number(count) : n.limit;
		const width = model.checks.length;
		const rejected = new Tape<Check["rule"]>();
		const failures = new Tape<{ c: Check; cursor?: bigint }>();
		for (const c of model.checks) failures.push({ c });
		for (let visit = 0; visit < visits && rejected.length < width; visit++) {
			let remaining = BigInt(visit);
			const choices = [];
			for (let i = model.p.widths.length - 1n; i >= 0n; i--) {
				const radix = model.p.widths.get(i);
				ok(radix);
				const digit = Number(remaining % BigInt(radix));
				if (digit) choices.unshift({ slot: String(i), digit });
				remaining /= BigInt(radix);
			}
			strictEqual(remaining, 0n);
			const read = evaluate(model.p.code, choices);
			strictEqual(read(model.valid), 0n);
			let i = 0n;
			for (const row of failures) {
				if (row.cursor === undefined && read(row.c.term) === 0n) {
					row.cursor = BigInt(visit) * width + i;
					rejected.push(row.c.rule);
				}
				i++;
			}
		}
		deepStrictEqual(report.rejected, rejected.receipt());
		lines.push("(declare-const position Int)");
		let index = 0n;
		for (const { c, cursor } of failures) {
			const failure = `(and (= ${reg(model.valid)} 0) (= ${reg(c.term)} 0) (= position (+ (* ${rank} ${width}) ${index})))`;
			if (cursor === undefined) check(failure, "unsat");
			else {
				check(and([failure, `(= position ${cursor})`]), "sat");
				check(and([failure, `(< position ${cursor})`]), "unsat");
			}
			index++;
		}
	}
	lines.push(`(assert ${and(guard)})`);
	if (!report.plan) {
		strictEqual(report.status, complete ? "infeasible" : "unknown");
		ok("rejected" in report);
		check("true", "unsat");
	} else {
		strictEqual(report.status, complete ? "optimal" : "feasible");
		function numeric(value: string) {
			match(value, /^(0|[1-9][0-9]*)(\.[0-9]{0,3}[1-9])?$/);
			const [whole, part = ""] = value.split(".");
			return BigInt(whole ?? "") * 10000n + BigInt(part.padEnd(4, "0"));
		}
		function point(plan: RoutePlan) {
			ok(Number.isSafeInteger(plan.unavailableBps));
			return {
				cost: numeric(plan.expectedMicros),
				latency: numeric(plan.worstLatencyMs),
				risk: BigInt(plan.unavailableBps),
			};
		}
		const frontier = report.frontier;
		ok(frontier);
		deepStrictEqual(
			frontier.find(
				(f) =>
					JSON.stringify(f.choices) === JSON.stringify(report.plan?.choices),
			),
			report.plan,
		);
		const seen = new Set<string>();
		let previous = -1n;
		const covered = frontier.map((plan) => {
			strictEqual(plan.scenarios.length, events.length);
			const values = point(plan);
			const summary = summarize(n, plan);
			deepStrictEqual(summary.reserved, plan.reserved);
			strictEqual(summary.availabilityBps, 10000 - plan.unavailableBps);
			for (const [rank, latency] of [
				[9500, summary.p95Ms],
				[9900, summary.p99Ms],
			] as const) {
				let below = 0,
					atOrBelow = 0;
				for (const [i, s] of plan.scenarios.entries()) {
					const mass = events[i]?.weight;
					ok(mass !== undefined);
					if (
						s.served &&
						(latency === "outage" || numeric(s.latencyMs) < numeric(latency))
					)
						below += mass;
					if (
						latency === "outage" ||
						(s.served && numeric(s.latencyMs) <= numeric(latency))
					)
						atOrBelow += mass;
				}
				ok(below < rank && rank <= atOrBelow);
			}
			const key = axes.map((a) => values[a]).join("/");
			ok(!seen.has(key));
			seen.add(key);
			let ordinal = 0n;
			let cursor = 0;
			const witness = Array.from(model.p.widths, (width, i) => {
				const entry = plan.choices[cursor];
				let v = 0;
				if (entry?.slot === String(i)) {
					ok(entry.digit > 0);
					v = entry.digit;
					cursor++;
				}
				ok(width && Number.isSafeInteger(v) && v >= 0 && v < width);
				ordinal = ordinal * BigInt(width) + BigInt(v);
				return `(= x${i} ${v})`;
			});
			strictEqual(cursor, plan.choices.length);
			ok(ordinal > previous, "frontier must preserve visit order");
			previous = ordinal;
			witness.push(`(= ${rank} ${ordinal})`);
			check(
				and([
					`(< ${rank} ${ordinal})`,
					...axes.map((a) => `(= ${scores[a]} ${values[a]})`),
				]),
				"unsat",
			);
			for (const a of axes) witness.push(`(= ${scores[a]} ${values[a]})`);
			deepStrictEqual(
				plan.reserved,
				n.resources
					.filter((r) => plan.reserved.includes(r.id))
					.map((r) => r.id),
			);
			for (const [id, terms] of active)
				witness.push(`(= ${or(terms)} ${plan.reserved.includes(id)})`);
			for (const [i, e] of events.entries()) {
				const s = plan.scenarios[i];
				ok(s);
				strictEqual(s.event, n.events[i]?.id);
				strictEqual(s.routes.length, s.served ? n.demands.length : 0);
				match(s.cashMicros, /^(0|[1-9][0-9]*)$/);
				ok(s.served === true || s.served === false);
				witness.push(
					`(= ${e.serve} ${s.served})`,
					`(= ${totals[i]} ${s.cashMicros})`,
					`(= ${e.delay} ${numeric(s.latencyMs)})`,
				);
				for (const [j, r] of s.routes.entries()) {
					strictEqual(r.demand, n.demands[j]?.id);
					const p = e.selections.find(
						(x) => x.demand === r.demand && x.path === r.path,
					);
					ok(p);
					ok(Number.isSafeInteger(r.recoveryMs));
					strictEqual(BigInt(r.recoveryMs), p.recovery);
					witness.push(p.selected);
				}
			}
			check(and(witness), "sat");
			const le = axes.map((a) => `(<= ${scores[a]} ${values[a]})`);
			const lt = axes.map((a) => `(< ${scores[a]} ${values[a]})`);
			check(and([...le, or(lt)]), "unsat");
			return `(not ${or(lt)})`;
		});
		const chosen = report.plan;
		deepStrictEqual(
			chosen,
			frontier.find(
				(plan) => point(plan)[n.objective] === point(chosen)[n.objective],
			),
			"first minimum",
		);
		check(
			`(< ${scores[n.objective]} ${point(report.plan)[n.objective]})`,
			"unsat",
		);
		check(`(not ${or(covered)})`, "unsat");
	}
	const output = execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:90"], {
		input: lines.join("\n"),
		maxBuffer: Math.max(1048576, 7 * answers.length),
		encoding: "utf8",
	});
	deepStrictEqual(output.trim().split(/\s+/), answers);
	return answers.length;
}
