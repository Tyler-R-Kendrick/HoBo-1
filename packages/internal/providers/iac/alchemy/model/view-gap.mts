import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { requireNextSequence } from "../dist/domain/view-sequence.js";
import { contract, properties } from "./domain-schema.mts";
import { matcher, parse, read, translator } from "./routing-syntax.mts";

const impl = parse(read("../dist/domain/view-sequence.js"));
const { match, capture } = matcher();
match(
	parse(
		'export function requireNextSequence(previous,incoming){if($gap){throw new RangeError("Routing view requires contiguous source events");}}',
	),
	impl,
);
const predicate = capture.get("$gap");
ok(predicate);
const emit = translator(
	new Map([
		["incoming", "incoming"],
		["previous", "saved"],
		["1", "1"],
		["envelope.seq", "incoming"],
	]),
);
export const sequenceGuard = emit(predicate)
	.replaceAll(/\bincoming\b/g, "seq")
	.replaceAll(/\bsaved\b/g, "checkpoint");
const updates = new Set<string>();
const run = (guard: string, version: string, script = read("ViewGap.smt2")) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
		input: script.replace("@guard", guard).replace("@version", version),
		encoding: "utf8",
	}).trim();
for (const [folder, name, count] of [
	["backend-routing", "FleetAssignmentView", 5],
	["stations", "TrafficRoutingView", 8],
] as const) {
	const file = parse(read("../dist/domain/" + folder + "/model.js"));
	const imports = file.statements.filter(
		(s) => ts.isImportDeclaration(s) && s.getText().includes("view-sequence"),
	);
	strictEqual(imports.length, 1);
	strictEqual(
		imports[0]?.getText(),
		'import { requireNextSequence } from "../view-sequence.js";',
	);
	const config = contract(file, name, "Domain.View");
	strictEqual(config.get("version")?.getText(), "1");
	const reducers = properties(config.get("evolve"));
	strictEqual(reducers.size, count);
	for (const [tag, fn] of reducers) {
		ok(ts.isArrowFunction(fn) && ts.isBlock(fn.body));
		strictEqual(fn.parameters[2]?.getText(), "{ envelope }");
		strictEqual(
			fn.body.statements[0]?.getText(),
			"requireNextSequence(state.sourceVersion, envelope.seq);",
		);
		const result = fn.body.statements.at(-1);
		ok(result && ts.isReturnStatement(result));
		const version = properties(result.expression).get("sourceVersion");
		ok(version);
		updates.add(
			emit(version)
				.replaceAll(/\bincoming\b/g, "seq")
				.replaceAll(/\bsaved\b/g, "checkpoint"),
		);
		strictEqual(emit(version), "incoming");
		strictEqual(
			run(emit(predicate), emit(version)),
			"unsat\nsat\nsat\nsat\nsat\n".repeat(2).trim(),
			tag,
		);
	}
}
for (const [guard, version] of [
	["false", "incoming"],
	["true", "incoming"],
	[emit(predicate), "saved"],
] as const)
	strictEqual(run(guard, version).split("\n")[0], "sat");
for (const [from, to] of [
	["(or reject (> received generation))", "reject"],
	["(and end (not abort))", "end"],
	["(and end (not abort))", "(not abort)"],
	["(ite publish checkpoint original)", "(ite publish checkpoint saved)"],
	["(ite publish state (select prefix original))", "state"],
	["(ite applied 1 0)", "1"],
] as const)
	strictEqual(
		run(
			emit(predicate),
			"incoming",
			read("ViewGap.smt2").replace(from, to),
		).split("\n")[5],
		"sat",
		from,
	);
throws(() => requireNextSequence(0, 2), RangeError);
requireNextSequence(Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER);
console.log(
	"All thirteen view reducers enforce contiguous input before publishing a source version",
);

strictEqual(updates.size, 1);
const [update] = updates;
ok(update);
export const sourceUpdate = update;
