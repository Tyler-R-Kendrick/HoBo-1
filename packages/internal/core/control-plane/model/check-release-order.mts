import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const result = execFileSync(
	process.env.HOBO_Z3 ?? "z3",
	[fileURLToPath(new URL("ReleaseOrder.smt2", import.meta.url))],
	{ encoding: "utf8" },
);
assert.deepEqual(result.trim().split(/\s+/), [
	"sat",
	"unsat",
	"unsat",
	"unsat",
	"sat",
]);
