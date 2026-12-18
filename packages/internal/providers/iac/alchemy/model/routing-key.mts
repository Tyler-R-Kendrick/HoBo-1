import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { FleetId } from "../dist/domain/backend-routing/ids.js";
import { RoutingSignal } from "../dist/domain/backend-routing/RoutingSignal.aggregate.js";
import { TrafficRouteId } from "../dist/domain/stations/ids.js";
import { TrafficRoute } from "../dist/domain/stations/TrafficRoute.aggregate.js";
import { schemaValue } from "./domain-schema.mts";
import { matcher, parse, read } from "./routing-syntax.mts";

const script = read("RoutingKey.smt2");
const prove = (first: number, last: number) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
		input: script
			.replace("@first", String(first))
			.replace("@last", String(last)),
		encoding: "utf8",
	}).trim();
for (const [folder, name, codec] of [
	["backend-routing", "FleetId", FleetId],
	["stations", "TrafficRouteId", TrafficRouteId],
] as const) {
	const ids = parse(read("../dist/domain/" + folder + "/ids.js"));
	const expr = schemaValue(ids, name);
	const expected = schemaValue(
		parse(
			'const key=Schema.NonEmptyString.check(Schema.isPattern($range)).pipe(Schema.brand("' +
				name +
				'"));',
		),
		"key",
	);
	const { match, capture } = matcher();
	match(expected, expr);
	const literal = capture.get("$range");
	ok(literal && ts.isRegularExpressionLiteral(literal));
	const parts =
		/^\/\^\[\^\\u([0-9a-fA-F]{4})-\\u([0-9a-fA-F]{4})\]\+\$\/u$/.exec(
			literal.getText(),
		);
	ok(parts?.[1] && parts[2]);
	const first = Number.parseInt(parts[1], 16),
		last = Number.parseInt(parts[2], 16);
	strictEqual(prove(first, last), "unsat\nsat\nsat\nsat\nsat");
	for (const [a, b] of [
		[first - 1, last],
		[first + 1, last],
		[first, last - 1],
		[first, last + 1],
	] as const)
		strictEqual(prove(a, b).split("\n")[0], "sat");
	throws(() => codec.make(""));
	for (const key of [
		"a\ud800",
		"\udfff",
		"x\ud800y",
		"\udc00\ud800",
		"\ud800\ud801\udc00",
	]) {
		throws(() => encodeURIComponent(key), URIError);
		throws(() => codec.make(key));
	}
	for (const key of [
		"\0",
		"a/b%:",
		"\ud7ff",
		"\ue000",
		"\ud800\udc00",
		"\udbff\udfff",
		"🚄\n",
	])
		strictEqual(decodeURIComponent(encodeURIComponent(codec.make(key))), key);
}
console.log(
	"Fleet and station identifier filters accept exactly nonempty URI-encodable UTF-16",
);
export function keyChecks(file: "TrafficRoute" | "RoutingSignal") {
	const station = file === "TrafficRoute";
	const aggregate = station ? TrafficRoute : RoutingSignal;
	const codec = station ? TrafficRouteId : FleetId;
	strictEqual(aggregate.definition.id, codec);
	const fields = [];
	for (const command of aggregate.definition.commands) {
		strictEqual(command.fields.aggregateId, codec);
		fields.push(
			command.tag +
				String.raw`.aggregateId: a string matching the RegExp ^[^\uD800-\uDFFF]+$`,
		);
	}
	return fields;
}
function namespace(value: string) {
	return Array.from(value).reduceRight(
		(suffix, c) => `(put ${c.charCodeAt(0)} ${suffix})`,
		"s",
	);
}
function verifyBackfill(path: string) {
	const src = read(`../node_modules/@alchemy.run/domain/${path}`);
	const module = ts.createSourceFile(path, src, ts.ScriptTarget.ES2022, true);
	const entries = new Map<string, ts.Expression[]>();
	function visit(node: ts.Node) {
		if (ts.isVariableDeclaration(node) && node.initializer) {
			const name = node.name.getText();
			entries.set(name, [...(entries.get(name) ?? []), node.initializer]);
		}
		ts.forEachChild(node, visit);
	}
	visit(module);
	function get(name: string) {
		const values = entries.get(name);
		strictEqual(values?.length, 1, name);
		const expr = values?.[0];
		ok(expr);
		return expr;
	}
	strictEqual(get("enc").getText(), "encodeURIComponent");
	function format(name: string, ...fields: string[]) {
		const expr = get(name);
		ok(ts.isArrowFunction(expr));
		strictEqual(
			expr.parameters.map((p) => p.name.getText()).join(","),
			name === "feedKey"
				? "target,stream"
				: name === "refKey"
					? "ref"
					: "target",
		);
		const body = expr.body;
		ok(ts.isTemplateExpression(body));
		strictEqual(body.templateSpans.length, fields.length);
		for (const [i, span] of body.templateSpans.entries())
			strictEqual(span.expression.getText(), fields[i]);
		return [
			body.head.text,
			...body.templateSpans.map((span) => span.literal.text),
		];
	}
	const [scanner, separator] = format("keysPrefix", "enc(target)");
	ok(scanner && separator && separator.length === 1);
	const [feed, split, end] = format("feedKey", "T(target)", "enc(stream)");
	ok(feed);
	strictEqual(split, separator);
	strictEqual(end, "");
	const wrapper = get("T");
	ok(ts.isArrowFunction(wrapper));
	strictEqual(wrapper.parameters.length, 1);
	strictEqual(wrapper.parameters[0]?.name.getText(), "target");
	strictEqual(wrapper.body.getText(), "enc(target)");
	strictEqual(scanner, "bf:sk:");
	strictEqual(feed, "bf:f:");
	deepStrictEqual(format("refKey", "enc(ref.source)", "enc(ref.id)"), [
		"",
		separator,
		"",
	]);
	strictEqual(separator, ":");
	for (const fragment of [
		`keys[\`\${keysPrefix(target)}\${enc(key)}\`] = true;`,
		"prefix: keysPrefix(target),",
		"const key = decodeURIComponent(row.slice(keysPrefix(target).length));",
	])
		strictEqual(src.split(fragment).length, 2, fragment);
	const program = read("BackfillKeys.smt2")
		.replace("@delimiter", String(separator.charCodeAt(0)))
		.replace("@scanner", namespace(scanner))
		.replace("@feed", namespace(feed));
	function check(input: string) {
		return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
			input,
			encoding: "utf8",
		}).trim();
	}
	strictEqual(
		check(program),
		"unsat\nunsat\nunsat\nsat\nunsat\nunsat\nunsat\nsat\nsat",
	);
	for (const [from, to, index] of [
		["() Int 58", "() Int 59", 0],
		["(distinct h 58)", "true", 1],
		["(= (suffix second) y)", "true", 2],
		["(cut (tail p) (tail s))", "(tail s)", 1],
		[namespace(feed), namespace(scanner), 6],
		[namespace(scanner), namespace(feed), 6],
	] as const)
		strictEqual(
			check(program.replace(from, to)).split("\n")[index],
			"sat",
			from,
		);
}
for (const path of ["lib/Backfill.js", "src/Backfill.ts"]) verifyBackfill(path);
