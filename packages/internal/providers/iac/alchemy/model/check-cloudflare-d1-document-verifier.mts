import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(
	join(root, "CloudflareD1DocumentVerifier.tla"),
	"utf8",
);
const config = readFileSync(
	join(root, "CloudflareD1DocumentVerifier.cfg"),
	"utf8",
);
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-cloudflare-d1-verifier-model-"),
);

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "CloudflareD1DocumentVerifier");

try {
	check("CloudflareD1DocumentVerifier", model, config);
	check(
		"CloudflareD1DocumentVerifierMutation",
		mutate('quarantined\' = (result = "unexpected")', "quarantined' = FALSE"),
		config,
		"NoRepeatedUnexpected",
	);
	check(
		"CloudflareD1DocumentVerifierWitness",
		model,
		`${config}\nINVARIANT NoQuarantine\n`,
		"NoQuarantine",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
