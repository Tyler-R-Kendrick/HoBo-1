import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "RivetDocumentBinding.tla"), "utf8");
const config = readFileSync(join(root, "RivetDocumentBinding.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-rivet-document-binding-model-"),
);

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "RivetDocumentBinding");

try {
	check("RivetDocumentBinding", model, config);

	const cases = [
		[
			String.raw`/\ phase = "new" /\ Valid`,
			String.raw`/\ phase = "new"`,
			"MappingRequiresAttestation",
		],
		[
			String.raw`/\ ~dispatched /\ grant /\ authority`,
			String.raw`/\ ~dispatched /\ grant`,
			"DispatchRequiresGrant",
		],
		[
			String.raw`/\ result = "pending" /\ authority`,
			String.raw`/\ result = "pending"`,
			"DisclosureRequiresAuthority",
		],
		[
			String.raw`/\ authoritySlots < 2`,
			String.raw`/\ authoritySlots < 3`,
			"TypeOK",
		],
		[
			String.raw`/\ ~dispatched /\ grant /\ authority /\ ~expired`,
			String.raw`/\ ~dispatched /\ grant /\ authority`,
			"DispatchBeforeDeadline",
		],
		[
			String.raw`/\ result = "pending" /\ authority /\ ~expired`,
			String.raw`/\ result = "pending" /\ authority`,
			"DisclosureBeforeDeadline",
		],
		[
			String.raw`Unknown == /\ dispatched /\ result = "pending"`,
			String.raw`Unknown == /\ result = "pending"`,
			"UnknownRequiresDispatch",
		],
		[
			String.raw`Unavailable == /\ phase = "mapped" /\ ~dispatched`,
			String.raw`Unavailable == /\ phase = "mapped"`,
			"UnavailableBeforeDispatch",
		],
		[
			String.raw`Commit == /\ dispatched /\ ~committed`,
			String.raw`Commit == /\ ~committed`,
			"EffectRequiresDispatch",
		],
		[
			String.raw`Denied == /\ phase = "mapped" /\ ~dispatched`,
			String.raw`Denied == /\ phase = "mapped"`,
			"DenialBeforeDispatch",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries())
		check(
			`RivetDocumentMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	for (const [index, invariant] of [
		"WitnessSuccess",
		"WitnessRevokedCommit",
		"WitnessQuarantine",
		"WitnessUnavailable",
		"WitnessDenied",
		"WitnessLateCommit",
		"WitnessLostResponse",
	].entries())
		check(
			`RivetDocumentWitness${index}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
	check(
		"RivetDocumentNoLateCommit",
		mutate(String.raw`result \in {"pending", "unknown"}`, 'result = "pending"'),
		`${config}\nINVARIANT WitnessLateCommit\n`,
	);
	check(
		"RivetDocumentNoLostResponse",
		mutate(
			String.raw`Unknown == /\ dispatched /\ result = "pending" /\ result' = "unknown"`,
			String.raw`Unknown == /\ dispatched /\ result = "pending" /\ (~authority \/ expired) /\ result' = "unknown"`,
		),
		`${config}\nINVARIANT WitnessLostResponse\n`,
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
