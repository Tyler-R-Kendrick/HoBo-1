import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "MessagingScopeStartup.tla"), "utf8");
const config = readFileSync(join(root, "MessagingScopeStartup.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-messaging-scope-startup-model-"),
);

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "MessagingScopeStartup");

try {
	check("MessagingScopeStartup", model, config);
	check(
		"MessagingScopeStartupBeginMutation",
		mutate(
			String.raw`Begin(h) == /\ stage[h] = "idle" /\ h \notin revoked`,
			String.raw`Begin(h) == /\ stage[h] = "idle"`,
		),
		config,
		"NoRevokedBegin",
	);
	check(
		"MessagingScopeStartupInvokeMutation",
		mutate(
			String.raw`Invoke(h) == /\ stage[h] = "pending" /\ h \notin revoked`,
			String.raw`Invoke(h) == /\ stage[h] = "pending"`,
		),
		config,
		"NoRevokedInvoke",
	);
	check(
		"MessagingScopeStartupCompleteMutation",
		mutate(
			String.raw`Complete(h) == /\ stage[h] = "running" /\ h \notin revoked`,
			String.raw`Complete(h) == /\ stage[h] = "running"`,
		),
		config,
		"NoRevokedComplete",
	);
	check(
		"MessagingScopeStartupMetadataMutation",
		mutate(
			String.raw`ReadMetadata(h) == /\ h \notin revoked`,
			String.raw`ReadMetadata(h) == /\ h \in Hosts`,
		),
		config,
		"NoRevokedMetadata",
	);
	check(
		"MessagingScopeStartupWitnessIndependentStart",
		model,
		`${config}\nINVARIANT WitnessIndependentStart\n`,
		"WitnessIndependentStart",
	);
	check(
		"MessagingScopeStartupWitnessIndependentMetadata",
		model,
		`${config}\nINVARIANT WitnessIndependentMetadata\n`,
		"WitnessIndependentMetadata",
	);
	check(
		"MessagingScopeStartupWitnessDeniedMetadata",
		model,
		`${config}\nINVARIANT WitnessDeniedMetadata\n`,
		"WitnessDeniedMetadata",
	);
	check(
		"MessagingScopeStartupWitnessRejectedStart",
		model,
		`${config}\nINVARIANT WitnessRejectedStart\n`,
		"WitnessRejectedStart",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
