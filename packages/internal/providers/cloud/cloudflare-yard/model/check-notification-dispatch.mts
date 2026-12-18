import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "NotificationDispatch.tla"), "utf8");
const config = readFileSync(join(root, "NotificationDispatch.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-notification-dispatch-"));
const check = createModelCheck(scratch, "NotificationDispatch");
try {
	check("NotificationDispatch", model, config);
	const mutations = [
		[
			"valid /\\ entry /\\ capacity /\\ dispatchAuth)",
			"valid /\\ entry /\\ capacity /\\ TRUE)",
			"BeforeDispatch",
		],
		[
			"valid /\\ entry /\\ capacity /\\ dispatchAuth)",
			"valid /\\ entry /\\ TRUE /\\ dispatchAuth)",
			"BeforeDispatch",
		],
		[
			"ELSE IF sentOk /\\ receiptOk /\\ completionAuth\n",
			"ELSE IF sentOk /\\ receiptOk /\\ TRUE\n",
			"AcceptedEvidence",
		],
		[
			'THEN "accepted" ELSE "unknown"',
			'THEN "accepted" ELSE "accepted"',
			"AcceptedEvidence",
		],
	] as const;
	for (const [index, [before, after, invariant]] of mutations.entries()) {
		if (model.split(before).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`NotificationDispatchMutation${index}`,
			model.replace(before, after),
			config,
			invariant,
		);
	}
	for (const invariant of [
		"InvalidWitness",
		"CapacityWitness",
		"RevokedWitness",
		"AcceptedWitness",
		"UnknownWitness",
	])
		check(
			`NotificationDispatch${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
