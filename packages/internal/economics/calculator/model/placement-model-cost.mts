import { ok, throws } from "node:assert/strict";
import ts from "typescript";
import { capture, program, theorem } from "./placement-binding.mts";

const model = program.statements.find(
	(node) => ts.isFunctionDeclaration(node) && node.name?.text === "modelCost",
);
ok(model);
const extract = capture(
	`function modelCost(input) {
 const model=input.model;
 if($absent)return;
 if($nonmetered)return {kind:model.kind};
 const {source,currency,quotedDay,validUntilDay,tokensPerDay,pricePerToken,}=model;
 if($missing){return {kind:model.kind,reason:"missing-model-quote"};}
 if($currency){return {kind:model.kind,reason:"model-currency"};}
 if($validity){return {kind:model.kind,reason:"model-quote-outside-validity",};}
 const quote={kind:model.kind,source,currency,quotedDay,validUntilDay,};
 if($usage){return {...quote,reason:"missing-model-usage"};}
 const daily=mul(amount(tokensPerDay),amount(pricePerToken));
 return {...quote,tokensPerDay,pricePerToken,dailyEstimate:fmt(daily)};
}`,
	[model],
);
const terms = new Map(
	Object.entries({
		model: "present",
		"model.kind": "kind",
		'"metered"': "2",
		source: "source",
		currency: "currency",
		quotedDay: "quoted",
		validUntilDay: "until",
		pricePerToken: "price",
		tokensPerDay: "usage",
		"input.currency": "expectedCurrency",
		"input.startDay": "start",
	}),
);
function lift(node: ts.Node): string {
	if (ts.isParenthesizedExpression(node)) return lift(node.expression);
	if (
		ts.isPrefixUnaryExpression(node) &&
		node.operator === ts.SyntaxKind.ExclamationToken
	)
		return `(not ${lift(node.operand)})`;
	if (ts.isBinaryExpression(node)) {
		const op = node.operatorToken.getText();
		if (node.right.getText() === "undefined") {
			ok(op === "===");
			return `(not has${node.left.getText()})`;
		}
		const operators = new Map(
			Object.entries({
				"||": "or",
				"!==": "distinct",
				">": ">",
				"<=": "<=",
			}),
		);
		const operator = operators.get(op);
		ok(operator, op);
		return `(${operator} ${lift(node.left)} ${lift(node.right)})`;
	}
	const term = terms.get(node.getText());
	ok(term, node.getText());
	return term;
}
const bindings = Object.fromEntries(
	["absent", "nonmetered", "missing", "currency", "validity", "usage"].map(
		(key) => [key, lift(extract(key))],
	),
);
theorem("PlacementModelCost", bindings);
for (const [key, mutant] of [
	["absent", "false"],
	["nonmetered", "(= kind 2)"],
	["nonmetered", "(= kind 0)"],
	["missing", "false"],
	[
		"missing",
		"(or (not hascurrency) (not hasquotedDay) (not hasvalidUntilDay) (not haspricePerToken))",
	],
	[
		"missing",
		"(or (not hassource) (not hasquotedDay) (not hasvalidUntilDay) (not haspricePerToken))",
	],
	[
		"missing",
		"(or (not hassource) (not hascurrency) (not hasvalidUntilDay) (not haspricePerToken))",
	],
	[
		"missing",
		"(or (not hassource) (not hascurrency) (not hasquotedDay) (not haspricePerToken))",
	],
	[
		"missing",
		"(or (not hassource) (not hascurrency) (not hasquotedDay) (not hasvalidUntilDay))",
	],
	["currency", "(= currency expectedCurrency)"],
	["validity", "(or (>= quoted start) (<= until start))"],
	["validity", "(or (> quoted start) (< until start))"],
	["usage", "false"],
] as const) {
	throws(() => theorem("PlacementModelCost", { ...bindings, [key]: mutant }), {
		code: "ERR_ASSERTION",
	});
}
