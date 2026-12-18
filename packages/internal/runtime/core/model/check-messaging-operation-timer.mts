import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "MessagingOperationTimer.tla"), "utf8");
const config = readFileSync(join(root, "MessagingOperationTimer.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-messaging-operation-timer-model-"),
);

function replace(source: string, before: string, after: string) {
	if (source.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return source.replace(before, after);
}
const check = createModelCheck(scratch, "MessagingOperationTimer");
try {
	check("MessagingOperationTimer", model, config);
	check(
		"MessagingOperationTimerDispatchMutation",
		replace(
			model,
			'\nDispatch == /\\ phase = "armed"',
			'\nDispatch == /\\ phase \\in {"armed", "done"}',
		),
		config,
		"PreflightSafe",
	);
	check(
		"MessagingOperationTimerExpiredDispatchMutation",
		replace(
			model,
			'/\\ ~expired /\\ phase\' = "inflight"',
			'/\\ phase\' = "inflight"',
		),
		config,
		"PreflightSafe",
	);
	let capacity = replace(
		model,
		"/\\ timedOut' = TRUE",
		"/\\ timedOut' = TRUE /\\ occupied' = FALSE",
	);
	capacity = replace(
		capacity,
		"<<operation, fault, dispatched, occupied, expired, clockLate>>",
		"<<operation, fault, dispatched, expired, clockLate>>",
	);
	check(
		"MessagingOperationTimerCapacityMutation",
		capacity,
		config,
		"TimeoutRetainsCapacity",
	);
	check(
		"MessagingOperationTimerCancelMutation",
		replace(
			model,
			'/\\ fault\' = "cancel" /\\ occupied\' = FALSE /\\ outcome\' = "ok"',
			'/\\ fault\' = "cancel" /\\ occupied\' = FALSE /\\ outcome\' = "unknown"',
		),
		config,
		"CancelSafe",
	);
	check(
		"MessagingOperationTimerLateMutation",
		replace(
			model,
			'LateSettle == /\\ phase = "inflight" /\\ clockLate /\\ phase\' = "done"\n              /\\ occupied\' = FALSE /\\ outcome\' = "unknown"',
			'LateSettle == /\\ phase = "inflight" /\\ clockLate /\\ phase\' = "done"\n              /\\ occupied\' = FALSE /\\ outcome\' = "ok"',
		),
		config,
		"LateOutcomeSafe",
	);
	for (const witness of [
		"WitnessSetupFailure",
		"WitnessEarlyFire",
		"WitnessEarlyFireThenFailure",
		"WitnessArmExpired",
		"WitnessCancelFailure",
		"WitnessTimeout",
		"WitnessQueue",
		"WitnessTopic",
		"WitnessJob",
		"WitnessSchedule",
		"WitnessSqlite",
		"WitnessAws",
		"WitnessCloudflare",
		"WitnessLate",
	])
		check(
			`MessagingOperationTimer${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
