import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindleKvTimer.tla"), "utf8");
const config = readFileSync(join(root, "BindleKvTimer.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-bindle-kv-timer-model-"));

function replace(source: string, before: string, after: string) {
	if (source.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return source.replace(before, after);
}
const check = createModelCheck(scratch, "BindleKvTimer");
try {
	check("BindleKvTimer", model, config);
	check(
		"BindleKvTimerDispatchMutation",
		replace(
			model,
			'\nDispatch == /\\ phase = "armed"',
			'\nDispatch == /\\ phase \\in {"armed", "done"}',
		),
		config,
		"PreflightSafe",
	);
	check(
		"BindleKvTimerExpiredDispatchMutation",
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
		"<<operation, fault, dispatched, occupied, expired>>",
		"<<operation, fault, dispatched, expired>>",
	);
	check(
		"BindleKvTimerCapacityMutation",
		capacity,
		config,
		"TimeoutRetainsCapacity",
	);
	check(
		"BindleKvTimerCancelMutation",
		replace(
			model,
			'/\\ fault\' = "cancel" /\\ occupied\' = FALSE /\\ outcome\' = "ok"',
			'/\\ fault\' = "cancel" /\\ occupied\' = FALSE /\\ outcome\' = "unknown"',
		),
		config,
		"CancelSafe",
	);
	for (const witness of [
		"WitnessSetupFailure",
		"WitnessEarlyFire",
		"WitnessArmExpired",
		"WitnessCancelFailure",
		"WitnessTimeout",
	])
		check(
			`BindleKvTimer${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
