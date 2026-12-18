import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "CloudflareD1DocumentBatch.tla"), "utf8");
const config = readFileSync(
	join(root, "CloudflareD1DocumentBatch.cfg"),
	"utf8",
);
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-cloudflare-d1-document-model-"),
);

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "CloudflareD1DocumentBatch");

try {
	check("CloudflareD1DocumentBatch", model, config);
	check(
		"CloudflareD1DocumentPartialMutation",
		mutate(
			"first' = TRUE /\\ second' = TRUE",
			"first' = TRUE /\\ second' = FALSE",
		),
		config,
		"AtomicBatch",
	);
	check(
		"CloudflareD1DocumentLostReplyWitness",
		model,
		`${config}\nINVARIANT NoLostCommittedReply\n`,
		"NoLostCommittedReply",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
