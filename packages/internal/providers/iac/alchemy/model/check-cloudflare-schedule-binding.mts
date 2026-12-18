import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "CloudflareScheduleBinding.tla"), "utf8");
const config = readFileSync(
	join(root, "CloudflareScheduleBinding.cfg"),
	"utf8",
);
const scratch = mkdtempSync(join(tmpdir(), "hobo-schedule-binding-model-"));

const check = createModelCheck(scratch, "CloudflareScheduleBinding");

try {
	check("CloudflareScheduleBinding", model, config);
	const suffix = "\n       /\\ mapped' = TRUE";
	const original =
		String.raw`/\ approved /\ sourceAfter /\ targetAfter /\ cronAfter` + suffix;
	if (model.split(original).length !== 2)
		throw new Error("model mutation target changed");
	const alternatives = [
		String.raw`/\ TRUE /\ sourceAfter /\ targetAfter /\ cronAfter`,
		String.raw`/\ approved /\ TRUE /\ targetAfter /\ cronAfter`,
		String.raw`/\ approved /\ sourceAfter /\ TRUE /\ cronAfter`,
		String.raw`/\ approved /\ sourceAfter /\ targetAfter /\ TRUE`,
	];
	for (const [index, replacement] of alternatives.entries())
		check(
			`CloudflareScheduleMutation${index}`,
			model.replace(original, replacement + suffix),
			config,
			"MappingVerified",
		);
	const before = String.raw`/\ ~mapped /\ sourceBefore /\ targetBefore /\ cronBefore`;
	if (model.split(before).length !== 2)
		throw new Error("model precheck target changed");
	const precheckMutations = [
		String.raw`/\ ~mapped /\ TRUE /\ targetBefore /\ cronBefore`,
		String.raw`/\ ~mapped /\ sourceBefore /\ TRUE /\ cronBefore`,
		String.raw`/\ ~mapped /\ sourceBefore /\ targetBefore /\ TRUE`,
	];
	for (const [index, replacement] of precheckMutations.entries())
		check(
			`CloudflareSchedulePrecheckMutation${index}`,
			model.replace(before, replacement),
			config,
			"MappingVerified",
		);
	check(
		"CloudflareScheduleWitness",
		model,
		`${config}\nINVARIANT WitnessMapped\n`,
		"WitnessMapped",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
