import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
	type Path,
	parseNetwork,
	pathsBetween,
	type Resource,
} from "../dist/index.js";

function certify(
	resources: Resource[],
	source: string,
	target: string,
	paths: Path[],
) {
	const edges = new Map(resources.map((r, i) => [r.id, i]));
	strictEqual(edges.size, resources.length);
	const nodes = Array.from(
		new Set([source, target, ...resources.flatMap((r) => [r.from, r.to])]),
	);
	const steps = Array.from({ length: nodes.length - 1 }, (_, i) => i);
	const ids = new Set<string>();
	const lines = ["(set-logic QF_LIA)", "(define-fun v0 () Int 0)"];
	for (const i of steps) {
		const next = `v${i + 1}`;
		lines.push(`(declare-const e${i} Int)(declare-const ${next} Int)`);
		const cases = resources.map(
			(r, k) =>
				`(and (= e${i} ${k}) (= v${i} ${nodes.indexOf(r.from)}) (= ${next} ${nodes.indexOf(r.to)}))`,
		);
		lines.push(
			`(assert (ite (= v${i} 1) (and (= e${i} (- 1)) (= ${next} 1)) (or false ${cases.join(" ")})))`,
		);
		for (let j = 0; j <= i; j++)
			lines.push(`(assert (or (= v${i} 1) (distinct ${next} v${j})))`);
	}
	lines.push(`(assert (= v${steps.length} 1))`);
	for (const path of paths) {
		strictEqual(path.id, JSON.stringify(path.hops));
		ok(!ids.has(path.id));
		ids.add(path.id);
		let at = source;
		const visited = new Set([source]);
		for (const id of path.hops) {
			const r = resources[edges.get(id) ?? -1];
			ok(r);
			strictEqual(r.from, at);
			ok(!visited.has(r.to));
			visited.add(r.to);
			at = r.to;
		}
		strictEqual(at, target);
		lines.push(
			`(assert (not (and ${path.hops.map((id, i) => `(= e${i} ${edges.get(id)})`).join(" ")})))`,
		);
	}
	lines.push("(check-sat)");
	strictEqual(
		execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:60"], {
			encoding: "utf8",
			input: lines.join("\n"),
		}).trim(),
		"unsat",
	);
}

const [file, source, target] = process.argv.slice(2);
if (file) {
	ok(source && target);
	const n = parseNetwork(JSON.parse(readFileSync(file, "utf8")));
	const paths = pathsBetween(n.resources, source, target, n.limit);
	certify(n.resources, source, target, paths);
	console.log(paths.length, "directed simple paths certified");
} else {
	const base = parseNetwork(
		JSON.parse(
			readFileSync(
				new URL("../contracts/pacts/network.pact.json", import.meta.url),
				"utf8",
			),
		).interactions[0].request.body,
	).resources[0];
	const resources = ["ab", "ab", "bc", "ac", "ba", "cc", "bd", "dc"].map(
		(pair, i) => ({
			...base,
			id: String(i),
			from: pair.charAt(0),
			to: pair.charAt(1),
		}),
	);
	const paths = pathsBetween(resources, "a", "c", 20);
	certify(resources, "a", "c", paths);
	certify(resources, "c", "a", pathsBetween(resources, "c", "a", 20));
	throws(() => certify(resources, "a", "c", paths.slice(1)), {
		name: "AssertionError",
	});
	throws(() => pathsBetween(resources, "a", "c", 1), /incomplete/);
	throws(
		() => pathsBetween([...resources, base, { ...base }], "a", "c", 20),
		/duplicate/,
	);
	console.log("Path soundness, completeness and missing-path control passed");
}
