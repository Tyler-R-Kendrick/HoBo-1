import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "QueuePagination.tla"), "utf8");
const config = readFileSync(join(root, "QueuePagination.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-queue-pagination-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "QueuePagination");

try {
	check("QueuePagination", model, config);
	const cases = [
		[
			String.raw`CHOOSE m \in Candidates : \A n \in Candidates: m <= n`,
			String.raw`CHOOSE m \in Candidates : \A n \in Candidates: m >= n`,
			"NoSkipped",
		],
		[
			String.raw`/\ revision = base /\ Candidates # {}`,
			String.raw`/\ Candidates # {}`,
			"NoStaleRead",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries()) {
		check(
			`PaginationMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	}
	for (const witness of ["NeverRead", "NeverRestart", "NeverFinished"]) {
		check(
			`PaginationWitness${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
