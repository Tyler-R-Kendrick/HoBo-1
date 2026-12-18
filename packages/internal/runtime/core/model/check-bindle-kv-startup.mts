import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindleKvStartup.tla"), "utf8");
const config = readFileSync(join(root, "BindleKvStartup.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-bindle-kv-startup-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "BindleKvStartup");

try {
	check("BindleKvStartup", model, config);
	check(
		"BindleKvStartupFenceMutation",
		mutate(
			String.raw`Fail == /\ start = "pending" /\ start' = "unknown" /\ active' = FALSE`,
			String.raw`Fail == /\ start = "pending" /\ start' = "unknown" /\ active' = TRUE`,
		),
		config,
		"FailureFences",
	);
	check(
		"BindleKvStartupUnarmedMutation",
		mutate(
			String.raw`Invoke == /\ start = "pending"`,
			String.raw`Invoke == /\ start \in {"arming", "pending"}`,
		),
		config,
		"NoUnarmedStart",
	);
	let late = mutate(
		String.raw`/\ lateFired' = TRUE`,
		String.raw`/\ lateFired' = TRUE /\ active' = FALSE`,
	);
	const lateUnchanged =
		"<<start, active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed, invoked, revoked>>";
	if (late.split(lateUnchanged).length !== 2)
		throw new Error("late timer mutation target changed");
	late = late.replace(
		lateUnchanged,
		"<<start, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed, invoked, revoked>>",
	);
	check(
		"BindleKvStartupLateTimerMutation",
		late,
		config,
		"LateTimerPreservesHost",
	);
	check(
		"BindleKvStartupWitnessLateTimer",
		model,
		`${config}\nINVARIANT WitnessLateTimer\n`,
		"WitnessLateTimer",
	);
	check(
		"BindleKvStartupWitnessArmFailure",
		model,
		`${config}\nINVARIANT WitnessArmFailure\n`,
		"WitnessArmFailure",
	);
	check(
		"BindleKvStartupWitnessStarted",
		model,
		`${config}\nINVARIANT WitnessStarted\n`,
		"WitnessStarted",
	);
	check(
		"BindleKvStartupWitnessFailure",
		model,
		`${config}\nINVARIANT WitnessFailure\n`,
		"WitnessFailure",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
