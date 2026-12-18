import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import type { Report } from "@alchemy.run/domain/Prove";

export function checkCommands(report: Report, expected: readonly string[]) {
	deepStrictEqual(report.outside, []);
	deepStrictEqual(report.assumptions, [
		"whole numbers are exact: a number stays within ±2^53, and a bigint has no limit",
		"a duration an input holds is a whole number of milliseconds",
		"code between two waits takes no time: a time limit never stops a computation that does not wait",
		"an event or rejection whose fields fail its schema crashes the command, and nothing is committed",
	]);
	const total = report.commands.reduce(
		(sum, command) => sum + BigInt(command.paths),
		0n,
	);
	ok(Number.isSafeInteger(report.agreement.compared));
	strictEqual(BigInt(report.agreement.compared), total);
	strictEqual(report.agreement.uncompared, 0);
	strictEqual(report.agreement.unordered, 0);
	deepStrictEqual(report.agreement.differs, []);
	const keys = report.commands.map((c) => c.command);
	deepStrictEqual([...keys].sort(), [...expected].sort());
	strictEqual(report.initial, true);
	const coverage = report.commands.map(
		({ command, paths, schema, accepted, dies }) => {
			strictEqual(accepted, true, command);
			strictEqual(dies, undefined, command);
			strictEqual(schema._tag, "Proved", command);
			ok(Number.isSafeInteger(paths) && paths > 0, command);
			return [command, paths];
		},
	);
	for (const invariant of report.invariants)
		strictEqual(invariant.initial, true, invariant.name);
	for (const rule of [...report.invariants, ...report.transitions]) {
		deepStrictEqual(
			rule.commands.map(({ command, paths, verdict }) => {
				strictEqual(verdict._tag, "Proved", rule.name);
				return [command, paths];
			}),
			coverage,
			rule.name,
		);
	}
	console.log(
		report.aggregate,
		"all commands have acceptance witnesses and every rule covers every command",
	);
}
