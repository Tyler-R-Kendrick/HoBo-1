import type { CheckEvidence, StageGateRecord } from "./types.js";

const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

export const RELEASE_CHECK_IDS = [
	"acceptance-plans-fresh",
	"acceptance-replay",
	"acceptance-evidence-intact",
] as const;

function validatePassedS0(record: StageGateRecord, issues: string[]): void {
	if (!record.signature.verified) {
		issues.push("passed record requires signature.verified === true");
	}
	if (!DIGEST_RE.test(record.artifact.digestSha256)) {
		issues.push("passed record requires artifact.digest_sha256");
	}
}

const REPLAY_ONLY = {
	model_calls: "0",
	frozen: "true",
	no_agent: "true",
	report_exit_code: "0",
} as const;

const INT64_MAX = 9_223_372_036_854_775_807n;

function countIn(
	evidence: CheckEvidence | undefined,
	key: string,
): bigint | undefined {
	const text = evidence?.[key];
	if (text === undefined || !/^\d+$/u.test(text)) return undefined;
	const count = BigInt(text);
	return count <= INT64_MAX ? count : undefined;
}

function validateReplayCounts(
	replay: CheckEvidence | undefined,
	issues: string[],
): void {
	const total = countIn(replay, "scenarios_total");
	const passed = countIn(replay, "scenarios_passed");
	const healed = countIn(replay, "scenarios_healed");
	if (total === undefined || passed === undefined || healed === undefined) {
		issues.push(
			"passed release record requires acceptance-replay evidence scenarios_total, scenarios_passed and scenarios_healed as decimal counts the CUE's strconv.Atoi reads (digits, at most 2^63 - 1)",
		);
	} else if (total === 0n || passed + healed === 0n) {
		issues.push(
			"passed release record requires acceptance-replay evidence that a scenario replayed (scenarios_total above 0, scenarios_passed + scenarios_healed above 0)",
		);
	}
}

function validateReplayEvidence(
	replay: CheckEvidence | undefined,
	issues: string[],
): void {
	if (!DIGEST_RE.test(replay?.report_digest ?? "")) {
		issues.push(
			"passed release record requires acceptance-replay evidence report_digest",
		);
	}
	if ((replay?.run_id ?? "") === "") {
		issues.push(
			"passed release record requires acceptance-replay evidence run_id",
		);
	}
	for (const [key, value] of Object.entries(REPLAY_ONLY)) {
		if (replay?.[key] !== value) {
			issues.push(
				`passed release record requires acceptance-replay evidence ${key} "${value}"`,
			);
		}
	}
	validateReplayCounts(replay, issues);
}

function validatePassedRelease(
	record: StageGateRecord,
	issues: string[],
): void {
	const ids = record.checks.map((check) => check.checkId);
	if (ids.join(",") !== RELEASE_CHECK_IDS.join(",")) {
		issues.push(
			`passed release record requires exactly the checks ${RELEASE_CHECK_IDS.join(", ")} in that order`,
		);
	}
	const evidenceOf = (checkId: string): CheckEvidence | undefined =>
		record.checks.find((check) => check.checkId === checkId)?.evidence;
	const replay = evidenceOf("acceptance-replay");
	validateReplayEvidence(replay, issues);
	const intact = evidenceOf("acceptance-evidence-intact");
	if (
		intact?.run_id !== replay?.run_id ||
		intact?.report_digest !== replay?.report_digest ||
		(intact?.run_id ?? "") === ""
	) {
		issues.push(
			"passed release record requires acceptance-evidence-intact to name the replay's run_id and report_digest",
		);
	}
}

export function validatePassedRecordConstraints(
	record: StageGateRecord,
	issues: string[],
): void {
	if (record.status !== "passed") {
		return;
	}
	if (record.gateId !== "s0" && record.gateId !== "release") {
		issues.push('gate_id must be "s0" or "release" for passed records');
	}
	if (record.checks.length === 0) {
		issues.push("passed record requires at least one check");
	}
	for (const check of record.checks) {
		if (check.status !== "passed") {
			issues.push(
				`passed record requires every check passed (${check.checkId})`,
			);
		}
	}
	if (record.gateId === "release") {
		validatePassedRelease(record, issues);
	} else {
		validatePassedS0(record, issues);
	}
}
