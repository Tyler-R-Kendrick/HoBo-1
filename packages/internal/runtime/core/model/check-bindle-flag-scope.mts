import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindleFlagScope.tla"), "utf8");
const config = readFileSync(join(root, "BindleFlagScope.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-bindle-flag-scope-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}
const check = createModelCheck(scratch, "BindleFlagScope");
try {
	check("BindleFlagScope", model, config);
	for (const [index, [before, after, invariant]] of (
		[
			[String.raw`/\ active /\ granted`, String.raw`/\ active`, "OnlyGranted"],
			[
				String.raw`disclosed' = active /\ ~timedOut /\ (kind # "fallback" \/ returned = fallback)`,
				String.raw`disclosed' = active /\ ~timedOut`,
				"FallbackMatchesRequest",
			],
			[
				String.raw`disclosed' = active /\ ~timedOut /\ (kind # "fallback" \/ returned = fallback)`,
				String.raw`disclosed' = active /\ (kind # "fallback" \/ returned = fallback)`,
				"DisclosureIsCurrent",
			],
		] as const
	).entries())
		check(
			`BindleFlagScopeMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	const timeoutBefore = String.raw`/\ timedOut' = TRUE /\ outcome' = "unavailable"`;
	const timeoutAfter = String.raw`/\ timedOut' = TRUE /\ occupied' = FALSE /\ outcome' = "unavailable"`;
	const unchangedBefore = `<<granted, active, dispatched, occupied, settled, disclosed,
                          disclosureActive, quarantined, fallback, value, source>>`;
	const unchangedAfter = `<<granted, active, dispatched, settled, disclosed,
                          disclosureActive, quarantined, fallback, value, source>>`;
	const capacity = mutate(timeoutBefore, timeoutAfter);
	if (capacity.split(unchangedBefore).length !== 2)
		throw new Error("model mutation target changed");
	check(
		"BindleFlagScopeTimeoutMutation",
		capacity.replace(unchangedBefore, unchangedAfter),
		config,
		"RetainsCapacity",
	);
	check(
		"BindleFlagScopeQuarantineMutation",
		mutate(
			String.raw`/\ occupied /\ ~settled /\ ~quarantined
  /\ kind \in`,
			String.raw`/\ occupied /\ ~settled
  /\ kind \in`,
		),
		config,
		"QuarantineRetainsCapacity",
	);
	for (const witness of [
		"WitnessEvaluated",
		"WitnessFallback",
		"WitnessTimeout",
		"WitnessQuarantine",
	])
		check(
			`BindleFlagScope${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
