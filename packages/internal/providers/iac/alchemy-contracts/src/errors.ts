import type { FinancialDecision } from "./port.js";

export class AlchemyIacError extends Error {
	readonly requiresReconciliation: boolean;
	readonly executionOutcome: "not-started" | "unknown" | "completed";

	constructor(
		readonly code: string,
		message: string,
		readonly admission?: FinancialDecision,
		readonly reservationId?: string,
	) {
		super(`${code}: ${message}`);
		this.name = "AlchemyIacError";
		this.requiresReconciliation =
			reservationId !== undefined ||
			code === "ADMISSION_UNSUPPORTED_EVIDENCE" ||
			code === "APPLY_CLEANUP_UNCERTAIN" ||
			code === "EXECUTION_DEADLINE_BEFORE_ROUTE" ||
			code === "ROUTE_DEADLINE_UNKNOWN" ||
			code === "ADMISSION_DEADLINE_UNKNOWN" ||
			code === "EXECUTION_DEADLINE_AFTER_ADMISSION" ||
			code === "PROVIDER_DEADLINE_UNKNOWN" ||
			code === "ROUTE_COMPLETION_DEADLINE_UNKNOWN" ||
			code === "ADMISSION_OUTCOME_UNKNOWN" ||
			code === "ADMISSION_RECEIPT_INVALID" ||
			code === "EXECUTION_IN_PROGRESS" ||
			code === "EXECUTION_OUTCOME_UNRESOLVED" ||
			code === "EXECUTION_ALREADY_CLAIMED" ||
			code === "ROUTE_OUTCOME_UNKNOWN" ||
			code === "ROUTE_IN_PROGRESS" ||
			code === "ROUTE_ALREADY_FINISHED" ||
			code === "ROUTE_PERMIT_UNVERIFIED" ||
			admission?.status === "uncertain" ||
			admission?.status === "replay" ||
			admission?.budget?.reservation === "held" ||
			admission?.budget?.reservation === "uncertain";
		this.executionOutcome =
			code === "PREVIEW_DEADLINE_EXCEEDED" ||
			code === "REFRESH_DEADLINE_EXCEEDED" ||
			code === "ADMISSION_UNSUPPORTED_EVIDENCE" ||
			code === "EXECUTION_DEADLINE_BEFORE_ROUTE" ||
			code === "ROUTE_DEADLINE_UNKNOWN" ||
			code === "ADMISSION_DEADLINE_UNKNOWN" ||
			code === "EXECUTION_DEADLINE_AFTER_ADMISSION" ||
			code === "STATE_IDENTITY_UNVERIFIED" ||
			code === "STATE_SCOPE_UNVERIFIED" ||
			code === "PLAN_CHANGED_AFTER_ADMISSION" ||
			code === "PLAN_UNINSPECTABLE_AFTER_ADMISSION"
				? "not-started"
				: code === "ROUTE_COMPLETION_DEADLINE_UNKNOWN" ||
						code === "APPLY_CLEANUP_UNCERTAIN" ||
						code === "APPLY_OUTPUT_UNREPRESENTABLE" ||
						code === "STATE_SCOPE_UNCERTAIN" ||
						code === "SOURCE_FENCE_UNCERTAIN" ||
						code === "COMPOSITE_AUTHORIZATION_UNCERTAIN"
					? "completed"
					: this.requiresReconciliation
						? "unknown"
						: "not-started";
	}
}
