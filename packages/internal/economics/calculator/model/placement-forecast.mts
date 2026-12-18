import { ok, throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { capture, parse, program, theorem } from "./placement-binding.mts";

const price = program.statements[5];
ok(price && ts.isFunctionDeclaration(price) && price.body);
const expr = capture(
	`const grant = amount(credit?.amount ?? "0");
const valid = credit ? active(credit, input.startDay) : false;
const days = decimalFromBigInt;
const unit = { coefficient: 1n, scale: input.minorDigits };
function round(value) {
 const result = roundDecimalToMultiple(value, unit, "half-up");
 if (!result) throw new RangeError("Invalid minor unit");
 return result;
}
function projection(length) {
 const fundedDays=$days;
 const credited=$credited;
 const recurring=$recurring;
 return {total:round($total),credited,doubleTransfer:round($stress),};
}
    const now = projection(1), month = projection(30), quarter = projection(90);
    return {
        status: "estimated",
        projection,
        totals: {
            dailyAfterCreditExpiry: fmt(round(daily)),
            today: fmt(now.total),
            day30: fmt(month.total),
            day90: fmt(quarter.total),
            day90DoubleTransfer: fmt(quarter.doubleTransfer),
            transfer: fmt(transfer),
            overlap: fmt(overlap),
            daily: {
                hosting: fmt(lines.hosting),
                disk: fmt(lines.disk),
                backups: fmt(lines.backups),
                network: fmt(lines.network),
                builds: fmt(lines.builds),
            },
            credit: credit
                ? {
                    available: valid ? fmt(grant) : "0",
                    expires: credit.expires,
                    applied30: fmt(month.credited),
                    applied90: fmt(quarter.credited),
                }
                : null,
        },
    };
`,
	price.body.statements.slice(12),
);
const funding = parse(
	readFileSync(new URL("../dist/funding.js", import.meta.url), "utf8"),
);
capture(
	`export function active(window,at){
 const start=window.starts??0;
 const end=window.expires??Infinity;
 if(end<=start)throw new RangeError("empty pricing window");
 return start<=at&&at<end;
}`,
	funding.statements.filter(
		(s) => ts.isFunctionDeclaration(s) && s.name?.text === "active",
	),
);
const names = new Map(
	Object.entries({
		"credit.starts ?? 0": "start",
		"input.startDay": "today",
		"credit.expires": "expires",
		credit: "credit",
		"0": "0",
		fundedDays: "funded",
		length: "days",
		grant: "grant",
		credited: "credited",
		daily: "daily",
		once: "once",
		recurring: "recurring",
		transfer: "transfer",
		"days(BigInt(fundedDays))": "funded",
		"days(BigInt(length))": "n",
	}),
);
const operations = new Map(
	Object.entries({
		"Math.min": "lo",
		"Math.max": "hi",
		minDecimal: "lo",
		add: "+",
		subtract: "-",
		mul: "*",
		"+": "+",
		"-": "-",
	}),
);
function lift(node: ts.Node): string {
	const name = names.get(node.getText());
	if (name) return name;
	if (ts.isConditionalExpression(node))
		return `(ite ${lift(node.condition)} ${lift(node.whenTrue)} ${lift(node.whenFalse)})`;
	if (ts.isBinaryExpression(node)) {
		const op = operations.get(node.operatorToken.getText());
		ok(op);
		return `(${op} ${lift(node.left)} ${lift(node.right)})`;
	}
	ok(
		ts.isCallExpression(node) &&
			!node.questionDotToken &&
			node.arguments.length === 2,
		node.getText(),
	);
	const op = operations.get(node.expression.getText());
	ok(op);
	return `(${op} ${node.arguments.map(lift).join(" ")})`;
}
const bindings = Object.fromEntries(
	["days", "credited", "recurring", "total", "stress"].map((k) => [
		k,
		lift(expr(k)),
	]),
);
theorem("PlacementForecast", bindings);
for (const [key, value] of [
	["days", "days"],
	["credited", "grant"],
	["stress", "total"],
] as const) {
	throws(() => theorem("PlacementForecast", { ...bindings, [key]: value }), {
		code: "ERR_ASSERTION",
	});
}
