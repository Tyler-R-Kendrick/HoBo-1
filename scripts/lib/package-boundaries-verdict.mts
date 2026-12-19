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

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const BoundaryVerdict: VerdictSchema<BoundaryVerdict> = {
	safeParse(value: unknown) {
		if (
			!isRecord(value) ||
			!Array.isArray(value.edges) ||
			!Array.isArray(value.violations) ||
			!Array.isArray(value.errors)
		)
			return { success: false };
		const edges: BoundaryEdge[] = [];
		for (const edge of value.edges) {
			if (
				!isRecord(edge) ||
				typeof edge.from_path !== "string" ||
				typeof edge.to_path !== "string"
			)
				return { success: false };
			edges.push({ from_path: edge.from_path, to_path: edge.to_path });
		}
		const violations: BoundaryViolation[] = [];
		for (const violation of value.violations) {
			if (
				!isRecord(violation) ||
				typeof violation.rule !== "string" ||
				typeof violation.from_path !== "string" ||
				typeof violation.to_path !== "string" ||
				violation.effect !== "deny"
			)
				return { success: false };
			violations.push({
				rule: violation.rule,
				from_path: violation.from_path,
				to_path: violation.to_path,
				effect: "deny",
			});
		}
		const errors: string[] = [];
		for (const err of value.errors) {
			if (typeof err !== "string") return { success: false };
			errors.push(err);
		}
		return { success: true, data: { edges, violations, errors } };
	},
};
