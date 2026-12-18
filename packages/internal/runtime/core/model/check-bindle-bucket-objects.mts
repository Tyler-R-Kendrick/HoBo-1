import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindleBucketObjects.tla"), "utf8");
const config = readFileSync(join(root, "BindleBucketObjects.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-bindle-bucket-objects-model-"),
);

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "BindleBucketObjects");

try {
	check("BindleBucketObjects", model, config);
	check(
		"BindleBucketCollisionMutation",
		mutate("Slot(b, n) == <<b, n>>", 'Slot(b, n) == <<"images", n>>'),
		config,
		"BucketIsolation",
	);
	check(
		"BindleBucketWitnessRead",
		model,
		`${config}\nINVARIANT WitnessRead\n`,
		"WitnessRead",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
