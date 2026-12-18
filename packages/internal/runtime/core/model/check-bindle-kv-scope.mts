import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindleKvScope.tla"), "utf8");
const config = readFileSync(join(root, "BindleKvScope.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-bindle-kv-scope-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "BindleKvScope");

try {
	check("BindleKvScope", model, config);
	const cases = [
		[
			String.raw`/\ active /\ op \in grant`,
			String.raw`/\ active`,
			"OnlyGranted",
		],
		[
			String.raw`/\ timedOut' = TRUE`,
			String.raw`/\ timedOut' = TRUE /\ occupied' = FALSE`,
			"RetainsCapacity",
		],
		[
			"<<grant, active, dispatched, occupied, settled, disclosed, quarantined, witResult>>",
			"<<grant, active, dispatched, settled, disclosed, quarantined, witResult>>",
			"RetainsCapacity",
		],
		[
			String.raw`/\ timedOut' = TRUE
           /\ outcome' = IF dispatched = "get" THEN "unavailable" ELSE "unknown"`,
			String.raw`/\ timedOut' = TRUE
           /\ outcome' = "unavailable"`,
			"UncertainMutation",
		],
		[
			String.raw`disclosed' = active /\ ~timedOut`,
			"disclosed' = active",
			"DisclosureAfterDispatch",
		],
		[
			String.raw`Settle == /\ occupied /\ ~settled /\ ~quarantined`,
			String.raw`Settle == /\ occupied /\ ~settled`,
			"QuarantineRetainsCapacity",
		],
	] as const;
	if (model.split(cases[2][0]).length !== 2)
		throw new Error("model mutation target changed");
	const capacity = mutate(cases[1][0], cases[1][1]).replace(
		cases[2][0],
		cases[2][1],
	);
	check("BindleKvScopeCapacityMutation", capacity, config, "RetainsCapacity");
	for (const [index, [before, after, invariant]] of [
		cases[0],
		cases[3],
		cases[4],
		cases[5],
	].entries()) {
		check(
			`BindleKvScopeMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	}
	check(
		"BindleKvScopeWitUnknownMutation",
		mutate(
			'witResult\' = "unknown" /\\ outcome\' = "unknown"',
			'witResult\' = "unknown" /\\ outcome\' = "ok"',
		),
		config,
		"WitUnknownPreserved",
	);
	check(
		"BindleKvScopeWitDenialMutation",
		mutate(
			'witResult\' = "denied" /\\ outcome\' = "forbidden"',
			'witResult\' = "denied" /\\ outcome\' = "ok"',
		),
		config,
		"WitDenialPreserved",
	);
	check(
		"BindleKvScopeWitMalformedMutation",
		mutate(
			String.raw`/\ witResult' = "malformed"
                /\ outcome' = IF dispatched = "get" THEN "unavailable" ELSE "unknown"`,
			String.raw`/\ witResult' = "malformed"
                /\ outcome' = "ok"`,
		),
		config,
		"WitMalformedIsUncertain",
	);
	for (const witness of [
		"WitnessWitUnknown",
		"WitnessWitDenied",
		"WitnessWitMalformed",
		"WitnessTimeout",
		"WitnessDisclosure",
		"WitnessQuarantine",
	]) {
		check(
			`BindleKvScope${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
