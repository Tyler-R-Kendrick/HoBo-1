import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "RivetKvBinding.tla"), "utf8");
const config = readFileSync(join(root, "RivetKvBinding.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-rivet-kv-binding-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "RivetKvBinding");

try {
	check("RivetKvBinding", model, config);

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
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries())
		check(`RivetKvMutation${index}`, mutate(before, after), config, invariant);
	for (const [index, invariant] of [
		"WitnessSuccess",
		"WitnessRevokedCommit",
		"WitnessQuarantine",
	].entries())
		check(
			`RivetKvWitness${index}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
