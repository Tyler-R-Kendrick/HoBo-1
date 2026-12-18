import { deepStrictEqual, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const rounding = { floor: "Rounding", ceil: "Rounding", "half-up": "Rounding" };
const evidence = {
	"PlacementModel.kind": {
		local: "PlacementExtras",
		"user-managed-subscription": "PlacementExtras",
		metered: "PlacementExtras",
	},
	"PlacementTerms.choice": {
		stay: "PlacementAdmission",
		move: "PlacementAdmission",
		pause: "PlacementAdmission",
	},
	"MeterRate.mode": {
		graduated: "Tariff",
		volume: "Tariff",
		package: "Charges",
	},
	"Measurement.aggregation": {
		sum: "Aggregate",
		peak: "Aggregate",
		unique: "Aggregate",
		count: "Aggregate",
		percentile: "Metering",
		latest: "Window",
	},
	"Measurement.rounding": rounding,
	"Valuation.rounding": rounding,
	"Predicate.relation": {
		lt: "Operands",
		le: "Operands",
		eq: "Operands",
		ne: "Operands",
		ge: "Operands",
		gt: "Operands",
	},
	"Posting.kind": {
		charge: "Journal",
		refund: "Journal",
		credit: "Inventory",
		debit: "Lots",
		set: "Operands",
	},
	"Decision.mode": {
		one: "PolicyTree",
		optional: "PolicyTree",
		all: "Journal",
	},
	"CommercialRequest.objective": {
		unit: "Outcome",
		expected: "Policy",
		worst: "TailRisk",
		percentile: "Distribution",
		tail: "Distribution",
		breach: "Journal",
	},
};
export function verifyCoverage(registered: ReadonlySet<string>) {
	const file = ts.createSourceFile(
		"types.ts",
		readFileSync(
			new URL("../src/_generated/cue/data_models/types.ts", import.meta.url),
			"utf8",
		),
		ts.ScriptTarget.ES2022,
	);
	const fields = new Set<string>();
	for (const statement of file.statements) {
		if (!ts.isInterfaceDeclaration(statement)) continue;
		for (const member of statement.members) {
			if (!ts.isPropertySignature(member) || !member.type) continue;
			let type = member.type;
			while (ts.isParenthesizedTypeNode(type)) type = type.type;
			if (!ts.isUnionTypeNode(type)) continue;
			const field: string = `${statement.name.text}.${member.name.getText(file)}`;
			const laws: Readonly<Record<string, string>> =
				evidence[field as keyof typeof evidence];
			ok(laws, `unregistered alternatives for ${field}`);
			const names = type.types.map((t) => {
				if (!ts.isLiteralTypeNode(t) || !ts.isStringLiteral(t.literal))
					throw new Error(`unclassified alternative in ${field}`);
				return t.literal.text;
			});
			deepStrictEqual(names.sort(), Object.keys(laws).sort(), field);
			for (const model of Object.values(laws)) ok(registered.has(model), model);
			fields.add(field);
		}
	}
	deepStrictEqual(fields, new Set(Object.keys(evidence)));
}
