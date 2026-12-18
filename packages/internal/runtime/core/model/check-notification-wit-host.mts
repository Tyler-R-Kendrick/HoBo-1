import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "NotificationWitHost.tla"), "utf8");
const config = readFileSync(join(root, "NotificationWitHost.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-notification-wit-host-model-"),
);

const check = createModelCheck(scratch, "NotificationWitHost");

try {
	check("NotificationWitHost", model, config);
	const mutations = [
		["Cardinality(Active) = 0", "Cardinality(Active) < 2", "CapacityBound"],
		[
			'ELSE IF effect[r] THEN "accepted" ELSE "rejected"',
			'ELSE IF effect[r] THEN "rejected" ELSE "accepted"',
			"NoFalseSuccess",
		],
		[
			'ELSE IF effect[r] THEN "accepted" ELSE "rejected"',
			'ELSE IF effect[r] THEN "rejected" ELSE "rejected"',
			"NoFalseRejection",
		],
		[
			String.raw`/\ outcome' = [outcome EXCEPT ![r] = "unknown"]`,
			String.raw`/\ outcome' = [outcome EXCEPT ![r] = "rejected"]`,
			"TimeoutIsUnknown",
		],
	];
	for (const [index, [from, to, invariant]] of mutations.entries()) {
		if (!model.includes(from)) throw new Error(`Missing mutation ${index}`);
		check(
			`NotificationWitMutation${index}`,
			model.replace(from, to),
			config,
			invariant,
		);
	}
	for (const invariant of [
		"WitnessLateCommit",
		"WitnessRepeatedDelivery",
		"WitnessRejected",
		"WitnessAccepted",
	]) {
		check(
			`NotificationWit${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
