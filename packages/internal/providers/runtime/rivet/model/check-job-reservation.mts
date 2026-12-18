import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "JobReservation.tla"), "utf8");
const config = readFileSync(join(root, "JobReservation.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-rivet-job-model-"));

const check = createModelCheck(scratch, "JobReservation");

try {
	check("JobReservation", model, config);
	const cases = [
		[
			String.raw`/\ attempts < 2
               /\ attempts = 0`,
			String.raw`/\ attempts < 2
               /\ TRUE`,
			"AtMostOneDispatch",
		],
		[
			String.raw`/\ native /\ ~receipt`,
			String.raw`/\ ~receipt`,
			"ReceiptMeansAccepted",
		],
		[
			String.raw`/\ receipt
             /\ phase'`,
			String.raw`/\ TRUE
             /\ phase'`,
			"NoFalseSuccess",
		],
		[
			"ELSE IF reservation = payload[r]",
			"ELSE IF reservation # payload[r]",
			"NoFalseConflict",
		],
	];
	for (const [index, [from, to, invariant]] of cases.entries()) {
		if (!model.includes(from)) throw new Error(`Missing mutation ${index}`);
		check(
			`JobReservationMutation${index}`,
			model.replace(from, to),
			config,
			invariant,
		);
	}
	for (const invariant of [
		"WitnessLostAccepted",
		"WitnessRecovered",
		"WitnessConflict",
		"WitnessReplay",
	])
		check(
			`JobReservation${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
