import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindleDocumentGrants.tla"), "utf8");
const config = readFileSync(join(root, "BindleDocumentGrants.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-bindle-document-grants-model-"),
);

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "BindleDocumentGrants");

try {
	check("BindleDocumentGrants", model, config);
	const cases = [
		[
			String.raw`/\ snapshot = declared`,
			String.raw`/\ snapshot \in [Resources -> SUBSET Verbs]`,
			"SnapshotAgrees",
		],
		[
			String.raw`/\ ~mapped /\ \A r \in selected: binding[r] = r`,
			String.raw`/\ ~mapped`,
			"BoundDispatch",
		],
		[
			String.raw`/\ r \in selected /\ op \in snapshot[r]`,
			String.raw`/\ r \in selected`,
			"GrantedDispatch",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries())
		check(
			`BindleDocumentMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	for (const witness of ["WitnessRead", "WitnessWrite"])
		check(
			`BindleDocument${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
