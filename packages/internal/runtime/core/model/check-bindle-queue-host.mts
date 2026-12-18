import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindleQueueHost.tla"), "utf8");
const config = readFileSync(join(root, "BindleQueueHost.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-bindle-queue-host-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "BindleQueueHost");

try {
	check("BindleQueueHost", model, config);
	const cases = [
		[
			String.raw`/\ ~mapped /\ \A q \in Queues: binding[q] = q`,
			String.raw`/\ ~mapped`,
			"BoundDispatch",
		],
		[
			String.raw`/\ Verb(op) \in grants[q]`,
			String.raw`/\ TRUE`,
			"GrantedDispatch",
		],
		[
			String.raw`/\ dispatched # <<"none", "none">> /\ ~disclosed`,
			String.raw`/\ ~disclosed`,
			"DisclosureHasDispatch",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries()) {
		check(
			`BindleQueueHostMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	}
	for (const witness of ["WitnessDispatch", "WitnessDisclosure"]) {
		check(
			`BindleQueueHost${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
