import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";

const read = (path: string) =>
	readFileSync(new URL(path, import.meta.url), "utf8");
ok(/revision:\s+uint32 & >0/.test(read("../data-models/approved_move.cue")));
ok(/uint32 revision = 2;/.test(read("../data-models/approved_move.proto")));
const tree = ts.createSourceFile(
	"gateway.js",
	read("../dist/approved-move.js"),
	ts.ScriptTarget.ES2022,
	true,
);
const inspect = tree.statements.find(
	(node) => ts.isFunctionDeclaration(node) && node.name?.text === "inspect",
);
ok(inspect && ts.isFunctionDeclaration(inspect) && inspect.body);
const statements = inspect.body.statements;
const index = statements.findIndex(
	(node) => node.getText() === "const selected = recommendation.selected;",
);
ok(index >= 0);
const guard = statements[index + 1];
ok(
	guard && ts.isIfStatement(guard) && !guard.elseStatement,
	"Missing revision guard on recommendation",
);
strictEqual(
	guard.thenStatement.getText(),
	'throw new RangeError("Route revision exhausted");',
);
const condition = /^selected && route\.revision (===|>=|>|<) ([0-9]+)$/.exec(
	guard.expression.getText(),
);
ok(condition?.[1] && condition[2]);
const event = statements.find((n) =>
	n.getText().startsWith("const transition = selected && recommendation.cause"),
);
ok(event && ts.isVariableStatement(event));
const step = /revision: route\.revision \+ ([0-9]+),/.exec(
	event.getText(),
)?.[1];
ok(step);
const operator = condition[1] === "===" ? "=" : condition[1];
function prove(relation: string, limit: string, increment: string) {
	const input = `(set-logic QF_LIA)
 (declare-const revision Int)
 (declare-const selected Bool)
 (assert (<= 0 revision 4294967295))
 (define-fun next () Int (+ revision ${increment}))
 (define-fun stopped () Bool (and selected (${relation} revision ${limit})))
 (define-fun proposed () Bool (and selected (not stopped)))
 (push)(assert (and proposed (= next 4294967295)))(check-sat)(pop)
 (push)(assert stopped)(check-sat)(pop)
 (assert (or (and stopped (or (not selected) (< revision 4294967295)))
 (distinct proposed (and selected (< revision 4294967295)))
 (and proposed (or (not (<= 1 next 4294967295)) (not (= next (+ revision 1)))))))
 (check-sat)`;
	const result = execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	});
	strictEqual(result.trim(), "sat\nsat\nunsat");
}
prove(operator, condition[2], step);
for (const [op, limit, delta] of [
	[">", "4294967295", "1"],
	[">=", "4294967294", "1"],
	["=", "4294967295", "2"],
] as const)
	throws(() => prove(op, limit, delta), { code: "ERR_ASSERTION" });
