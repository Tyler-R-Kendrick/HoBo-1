import { ok, strictEqual } from "node:assert/strict";
import ts from "typescript";
export const parse = (body: string) =>
	ts.createSourceFile(
		"program.js",
		body,
		ts.ScriptTarget.ES2022,
		true,
		ts.ScriptKind.JS,
	);
export function bind(
	grammar: ts.Node,
	implementation: ts.Node,
	holes: Map<string, ts.Node>,
) {
	if (ts.isIdentifier(grammar) && grammar.text.startsWith("$")) {
		ok(!holes.has(grammar.text));
		holes.set(grammar.text, implementation);
		return;
	}
	strictEqual(implementation.kind, grammar.kind, implementation.getText());
	const children = implementation.getChildren();
	const pattern = grammar.getChildren();
	strictEqual(children.length, pattern.length);
	if (!children.length)
		strictEqual(implementation.getText(), grammar.getText());
	for (const [i, part] of pattern.entries()) {
		const child = children[i];
		ok(child);
		bind(part, child, holes);
	}
}

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
export const program = parse(
	readFileSync(new URL("../dist/placement-costs.js", import.meta.url), "utf8"),
);
export function capture(pattern: string, nodes: readonly ts.Node[]) {
	const tree = parse(pattern);
	const holes = new Map<string, ts.Node>();
	strictEqual(nodes.length, tree.statements.length);
	for (const [index, part] of tree.statements.entries()) {
		const node = nodes[index];
		ok(node);
		bind(part, node, holes);
	}
	return (name: string) => {
		const node = holes.get(`$${name}`);
		ok(node, name);
		return node;
	};
}
export function theorem(name: string, bindings: Record<string, string>) {
	let source = readFileSync(new URL(`./${name}.smt2`, import.meta.url), "utf8");
	for (const [key, value] of Object.entries(bindings)) {
		const mark = `@${key}@`;
		ok(source.includes(mark), key);
		source = source.replaceAll(mark, value);
	}
	const run = (input: string) =>
		execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
			input,
			encoding: "utf8",
		}).trim();
	strictEqual(run(source), "sat\nunsat");
	strictEqual(
		run(source.replace("(assert (not valid))", "(assert valid)")),
		"sat\nsat",
	);
}
