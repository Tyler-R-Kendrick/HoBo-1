import { ok, strictEqual } from "node:assert/strict";
import { constants } from "node:buffer";
import { execFileSync } from "node:child_process";
import type { Schema } from "./schema.mts";

type PointerBound = { depth: number; length: number };

export function recordsProof(schemas: ReadonlyMap<string, Schema>) {
	const rows: string[] = [];
	const answers: string[] = [];
	const remaining = new Set<string>();
	const verified = new Map<string, PointerBound>();
	const edges: string[] = [];
	const digits = String(4294967294).length;
	function visit(name: string): PointerBound {
		const known = verified.get(name);
		if (known) return known;
		ok(!remaining.has(name), name);
		remaining.add(name);
		const schema = schemas.get(name);
		ok(schema, name);
		ok(
			schema.type !== "array" &&
				!schema.$ref &&
				!schema.allOf?.some((part) => part.$ref),
			name,
		);
		let depth = 0,
			length = 0;
		const children = [];
		for (const [key, field] of Object.entries(schema.properties ?? {})) {
			ok(/^\w+$/.test(key));
			const list = field.type === "array";
			ok(
				!field.properties && (list || !field.items) && field.type !== "object",
			);
			const ref = field.$ref ?? field.items?.$ref ?? field.allOf?.[0]?.$ref;
			if (list)
				ok(
					ref &&
						field.items?.$ref === ref &&
						(field.prefixItems ?? []).every((item) => item.$ref === ref),
				);
			if (ref) ok(ref.startsWith("#/$defs/"));
			const child = ref
				? visit(ref.slice("#/$defs/".length))
				: { depth: 0, length: 0 };
			depth = Math.max(depth, child.depth + (list ? 2 : 1));
			length = Math.max(
				length,
				child.length + 1 + key.length + (list ? 1 + digits : 0),
			);
			children.push({ list, key, child });
		}
		for (const { list, key, child } of children)
			edges.push(
				`(edge ${depth} ${length} ${child.depth} ${child.length} ${key.length} ${list})`,
			);
		remaining.delete(name);
		verified.set(name, { depth, length });
		return { depth, length };
	}
	for (const name of schemas.keys()) visit(name);
	let maxDepth = 0,
		maxPointer = 0;
	for (const bound of verified.values()) {
		maxDepth = Math.max(maxDepth, bound.depth);
		maxPointer = Math.max(maxPointer, bound.length);
	}
	ok(edges.length && maxPointer <= constants.MAX_STRING_LENGTH);
	function query(condition: string, result: "sat" | "unsat") {
		rows.push(`(push)(assert ${condition})(check-sat)(pop)`);
		answers.push(result);
	}
	rows.push(`(declare-const atDepth Int)(declare-const used Int)(declare-const index Int)
 (declare-const decimalDigits Int)
 (define-fun fits ((d Int)(p Int)(levels Int)(chars Int)) Bool
  (and (<= 0 d) (<= 0 p) (<= (+ d levels) ${maxDepth}) (<= (+ p chars) ${maxPointer})))
 (define-fun edge ((levels Int)(chars Int)(sub Int)(tail Int)(key Int)(list Bool)) Bool
  (=> (fits atDepth used levels chars)
   (and (> levels sub)
    (fits (+ atDepth 1) (+ used 1 key) (ite list 1 0) (ite list (+ 1 decimalDigits) 0))
    (fits (+ atDepth (ite list 2 1)) (+ used 1 key (ite list (+ 1 decimalDigits) 0)) sub tail))))
 (assert (<= 0 index 4294967294))`);
	const width = Array.from({ length: digits - 1 }, (_, i) => i + 1).reduceRight(
		(rest, n) => `(ite (< index ${10n ** BigInt(n)}) ${n} ${rest})`,
		String(digits),
	);
	const decimalRange = (term: string) =>
		`(or ${Array.from({ length: digits }, (_, i) => `(and (= ${term} ${i + 1}) (<= ${i === 0 ? 0 : 10n ** BigInt(i)} index) (< index ${10n ** BigInt(i + 1)}))`).join(" ")})`;
	query(`(not ${decimalRange(width)})`, "unsat");
	query(
		`(not ${decimalRange(width.replaceAll("(< index", "(<= index"))})`,
		"sat",
	);
	rows.push(`(assert (= decimalDigits ${width}))`);
	for (let n = 1; n <= digits; n++) query(`(= decimalDigits ${n})`, "sat");

	const traversal = `(and ${edges.join(" ")})`;
	query(`(not ${traversal})`, "unsat");
	query("(and (= index 4294967294) (= atDepth 0) (= used 0))", "sat");
	query(
		`(not ${traversal.replaceAll(/\(edge (\d+) (\d+)/g, "(edge $1 0")})`,
		"sat",
	);
	query(`(not ${traversal.replaceAll(/\(edge \d+ /g, "(edge 0 ")})`, "sat");
	console.log(
		"Schema bounds",
		maxDepth,
		"path segments and",
		maxPointer,
		"UTF-16 code units per pointer",
	);
	function record(name: string, fields: string[], required: string[]) {
		const schema = schemas.get(name);
		ok(schema?.properties && schema.additionalProperties === false, name);
		rows.push("(push)(declare-const object Bool)(declare-const extra Bool)");
		function index(key: string) {
			const i = fields.indexOf(key);
			ok(i >= 0, key);
			return i;
		}
		for (const [i] of fields.entries())
			rows.push(`(declare-const p${i} Bool)(declare-const v${i} Bool)`);
		const truth = Object.keys(schema.properties).map((key) => {
			const i = index(key);
			return schema.required?.includes(key)
				? `(and p${i} v${i})`
				: `(=> p${i} v${i})`;
		});
		rows.push(
			`(define-fun expected () Bool (and object (not extra) ${truth.join(" ")}))`,
		);
		const missing = required.map((key) => `(not p${index(key)})`);
		rows.push(`(define-fun missing () Bool (or false ${missing.join(" ")}))`);
		let result = "true";
		for (let i = fields.length - 1; i >= 0; i--)
			result = `(ite (ite p${i} v${i} true) ${result} false)`;
		rows.push(
			`(define-fun accepted () Bool (ite object (ite missing false (ite extra false ${result})) false))`,
		);
		query("(distinct accepted expected)", "unsat");
		query("accepted", "sat");
		query("(and object extra (not missing) (not accepted))", "sat");
		for (const [i, key] of fields.entries()) {
			const rest = fields
				.map((_, j) => (j === i ? "true" : `(and p${j} v${j})`))
				.join(" ");
			query(
				`(and object (not extra) ${rest} p${i} (not v${i}) (not accepted))`,
				"sat",
			);
			query(
				`(and object (not extra) ${rest} (not p${i}) ${required.includes(key) ? "(not accepted)" : "accepted"})`,
				"sat",
			);
		}
		rows.push("(pop)");
	}
	function finish() {
		rows.push(`(push)
 (declare-const grant Bool)(declare-const present Bool)
 (declare-const number Bool)(declare-const expiry Real)(declare-const childErrors Int)
 (assert (= grant (= childErrors 0)))(assert (>= childErrors 0))
 (define-fun actual () Bool (ite (= childErrors 0)
   (ite (not present) false
   (ite (and number (is_int expiry)) (ite (> expiry 4294967295) false (not (< expiry 0))) false)) false))
 (define-fun requiredExpiry () Bool (and grant present number (is_int expiry) (<= 0 expiry) (< expiry 4294967296)))`);
		query("(distinct actual requiredExpiry)", "unsat");
		query("(and actual (= expiry 4294967295))", "sat");
		query("(and grant (not present) (not actual))", "sat");
		query("(and (not grant) present number (= expiry 0) (not actual))", "sat");
		rows.push("(pop)");
		ok(answers.length);
		const output = execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
			input: rows.join("\n"),
			encoding: "utf8",
		});
		strictEqual(output.trim(), answers.join("\n"));
		console.log(
			verified.size,
			"acyclic schema definitions and",
			answers.length,
			"record equivalence and branch queries checked",
		);
	}
	return { record, finish };
}
