import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "QueueRedrive.tla"), "utf8");
const config = readFileSync(join(root, "QueueRedrive.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-queue-redrive-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "QueueRedrive");

try {
	check("QueueRedrive", model, config);
	const cases = [
		[
			String.raw`/\ phase[c] = "pending" /\ snapshot[c] = revision /\ revision < 4`,
			String.raw`/\ phase[c] = "pending" /\ revision < 4`,
			"OneRedrive",
		],
		[
			String.raw`/\ phase[c] = "idle" /\ ~receipt /\ attempt = 1 /\ ~lease /\ ~live`,
			String.raw`/\ phase[c] = "idle" /\ ~receipt /\ attempt = 1 /\ ~live`,
			"SafeRedrive",
		],
		[
			String.raw`/\ phase[c] = "idle" /\ ~receipt /\ attempt = 1 /\ ~lease /\ ~live`,
			String.raw`/\ phase[c] = "idle" /\ ~receipt /\ attempt = 1 /\ ~lease`,
			"SafeRedrive",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries()) {
		check(`RedriveMutation${index}`, mutate(before, after), config, invariant);
	}
	for (const witness of ["NeverRedriven", "NeverRetried", "NeverFenced"]) {
		check(
			`RedriveWitness${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
