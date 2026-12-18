import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(
	join(root, "CloudflareContainerMapping.tla"),
	"utf8",
);
const config = readFileSync(
	join(root, "CloudflareContainerMapping.cfg"),
	"utf8",
);
const scratch = mkdtempSync(join(tmpdir(), "hobo-cloudflare-container-model-"));
const check = createModelCheck(scratch, "CloudflareContainerMapping");
try {
	check("CloudflareContainerMapping", model, config);
	const original = String.raw`/\ ~mapped /\ pinned /\ privatePort /\ validEnv /\ standalone`;
	if (model.split(original).length !== 2)
		throw new Error("model mutation target changed");
	const mutations = [
		String.raw`/\ ~mapped /\ TRUE /\ privatePort /\ validEnv /\ standalone`,
		String.raw`/\ ~mapped /\ pinned /\ TRUE /\ validEnv /\ standalone`,
		String.raw`/\ ~mapped /\ pinned /\ privatePort /\ TRUE /\ standalone`,
		String.raw`/\ ~mapped /\ pinned /\ privatePort /\ validEnv /\ TRUE`,
	];
	for (const [index, replacement] of mutations.entries())
		check(
			`CloudflareContainerMutation${index}`,
			model.replace(original, replacement),
			config,
			"SafeMapping",
		);
	for (const field of ["imagePreserved", "portPreserved", "envPreserved"]) {
		const assignment = `${field}' = TRUE`;
		if (model.split(assignment).length !== 2)
			throw new Error("model preservation target changed");
		check(
			`CloudflareContainer${field}Mutation`,
			model.replace(assignment, `${field}' = FALSE`),
			config,
			"SafeMapping",
		);
	}
	check(
		"CloudflareContainerWitness",
		model,
		`${config}\nINVARIANT WitnessMapped\n`,
		"WitnessMapped",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
