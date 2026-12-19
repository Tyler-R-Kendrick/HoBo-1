import {
	asList,
	asObject,
	asText,
	type JsonValue,
} from "../ci/attestation.mts";
import type { VerdictSchema } from "./check-verdict.mts";

export type BoundaryEdge = {
	readonly from_path: string;
	readonly to_path: string;
};

export type BoundaryViolation = {
	readonly rule: string;
	readonly from_path: string;
	readonly to_path: string;
	readonly effect: "deny";
};

export type BoundaryVerdict = {
	readonly edges: readonly BoundaryEdge[];
	readonly violations: readonly BoundaryViolation[];
	readonly errors: readonly string[];
};

export const BoundaryVerdict: VerdictSchema<BoundaryVerdict> = {
	safeParse(value: JsonValue) {
		const obj = asObject(value);
		if (obj === undefined) return { success: false };
		const rawEdges = asList(obj.edges);
		const rawViolations = asList(obj.violations);
		const rawErrors = asList(obj.errors);
		if (
			rawEdges === undefined ||
			rawViolations === undefined ||
			rawErrors === undefined
		)
			return { success: false };
		const edges: BoundaryEdge[] = [];
		for (const edge of rawEdges) {
			const rec = asObject(edge);
			const fromPath = asText(rec?.from_path);
			const toPath = asText(rec?.to_path);
			if (fromPath === undefined || toPath === undefined)
				return { success: false };
			edges.push({ from_path: fromPath, to_path: toPath });
		}
		const violations: BoundaryViolation[] = [];
		for (const violation of rawViolations) {
			const rec = asObject(violation);
			const rule = asText(rec?.rule);
			const fromPath = asText(rec?.from_path);
			const toPath = asText(rec?.to_path);
			const effect = asText(rec?.effect);
			if (
				rule === undefined ||
				fromPath === undefined ||
				toPath === undefined ||
				effect !== "deny"
			)
				return { success: false };
			violations.push({
				rule,
				from_path: fromPath,
				to_path: toPath,
				effect: "deny",
			});
		}
		const errors: string[] = [];
		for (const err of rawErrors) {
			const text = asText(err);
			if (text === undefined) return { success: false };
			errors.push(text);
		}
		return { success: true, data: { edges, violations, errors } };
	},
};
