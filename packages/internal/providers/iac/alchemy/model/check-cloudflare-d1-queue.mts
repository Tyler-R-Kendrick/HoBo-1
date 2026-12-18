import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "CloudflareD1Queue.tla"), "utf8");
const config = readFileSync(join(root, "CloudflareD1Queue.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-cloudflare-d1-queue-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "CloudflareD1Queue");

try {
	check("CloudflareD1Queue", model, config);
	check(
		"CloudflareD1QueueCasMutation",
		mutate("snapshot[c] = revision", "TRUE"),
		config,
		"OneCommit",
	);
	check(
		"CloudflareD1QueueReplicaMutation",
		mutate("ReadRevision == revision", "ReadRevision == replica"),
		config,
		"RecoveryReadsPrimary",
	);
	check(
		"CloudflareD1QueueUnknownWitness",
		model,
		`${config}\nINVARIANT NoUnknownAfterCommit\n`,
		"NoUnknownAfterCommit",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
