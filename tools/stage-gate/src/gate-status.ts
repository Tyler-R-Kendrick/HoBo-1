import {
	allowed,
	conjunction,
	type Decision,
	denied,
	undetermined,
	type Verdict,
} from "@hobo/core/decision";
import type {
	CheckEvidence,
	CheckResult,
	CheckStatus,
	RecordStatus,
	StageGateCheck,
} from "./types.js";

export const REQUIRED_EVIDENCE_ENV = "HOBO_STAGE_GATE_REQUIRED_EVIDENCE";

export const CHECK_OUTPUT_LIMIT = 16 * 1024 * 1024;

export const NOT_STARTED_EXIT_CODE = -1;

export const NOT_RUN_EXIT_CODE = 3;

export function checkStatusOf(
	check: StageGateCheck,
	exitCode: number,
): CheckStatus {
	if (exitCode === 0) return "passed";
	return check.notRunExitCodes?.includes(exitCode) ? "not_run" : "failed";
}

export function unmetRequirements(
	check: StageGateCheck,
	passed: ReadonlyMap<string, CheckEvidence>,
): readonly string[] {
	return (check.requires ?? []).filter((checkId) => !passed.has(checkId));
}

export function requiredEvidenceOf(
	check: StageGateCheck,
	passed: ReadonlyMap<string, CheckEvidence>,
): string | undefined {
	const required = check.requires ?? [];
	if (required.length === 0) return undefined;
	return JSON.stringify(
		Object.fromEntries(required.map((id) => [id, passed.get(id) ?? {}])),
	);
}

const RECORD_STATUS_BY_VERDICT = {
	allow: "passed",
	deny: "failed",
	unknown: "not_run",
} as const satisfies Record<Verdict, RecordStatus>;

function checkDecision(check: CheckResult): Decision {
	if (check.status === "passed") return allowed();
	if (check.status === "failed") return denied(`${check.checkId} failed`);
	return undetermined(`${check.checkId} ${check.status}`);
}

export function gateDecision(checks: readonly CheckResult[]): Decision {
	return conjunction(checks.map(checkDecision), denied("no checks ran"));
}

export function recordStatusOf(checks: readonly CheckResult[]): RecordStatus {
	return RECORD_STATUS_BY_VERDICT[gateDecision(checks).verdict];
}

export function runnerExitCodeOf(status: RecordStatus): number {
	if (status === "passed") return 0;
	return status === "not_run" ? NOT_RUN_EXIT_CODE : 1;
}
