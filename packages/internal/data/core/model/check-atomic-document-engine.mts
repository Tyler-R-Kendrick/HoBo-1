import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "AtomicDocumentEngine.tla"), "utf8");
const config = readFileSync(join(root, "AtomicDocumentEngine.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-atomic-document-engine-model-"),
);

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "AtomicDocumentEngine");

try {
	check("AtomicDocumentEngine", model, config);
	const cases = [
		[
			`stored' = <<captured, captured>>`,
			`stored' = <<captured, 0>>`,
			"AtomicBatch",
		],
		[
			`stored' = <<captured, captured>>`,
			`stored' = <<input, input>>`,
			"CapturedBatch",
		],
		[
			String.raw`/\ state = "pending" /\ dispatched /\ state' = "committed"`,
			String.raw`/\ state = "pending" /\ state' = "committed"`,
			"CommittedWasDispatched",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries()) {
		check(
			`AtomicDocumentMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	}
	for (const witness of ["WitnessUnknownBefore", "WitnessUnknownAfter"]) {
		check(
			`AtomicDocument${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
