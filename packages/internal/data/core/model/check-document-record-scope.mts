import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "DocumentRecordScope.tla"), "utf8");
const config = readFileSync(join(root, "DocumentRecordScope.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-document-record-scope-model-"),
);

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "DocumentRecordScope");

try {
	check("DocumentRecordScope", model, config);
	const cases = [
		[
			String.raw`/\ state = "idle" /\ allowed /\ verified /\ active`,
			String.raw`/\ state = "idle"`,
			"NoDeniedDispatch",
		],
		[
			String.raw`/\ state = "pending" /\ allowed /\ verified /\ active`,
			String.raw`/\ state = "pending"`,
			"NoDeniedDisclosure",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries())
		check(
			`DocumentRecordScopeMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	for (const witness of ["WitnessRevokedPending", "WitnessKnown"])
		check(
			`DocumentRecordScope${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
