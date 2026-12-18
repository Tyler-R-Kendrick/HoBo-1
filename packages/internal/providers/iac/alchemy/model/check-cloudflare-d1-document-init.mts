import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "CloudflareD1DocumentInit.tla"), "utf8");
const config = readFileSync(join(root, "CloudflareD1DocumentInit.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-cloudflare-d1-document-init-model-"),
);

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "CloudflareD1DocumentInit");

try {
	check("CloudflareD1DocumentInit", model, config);
	check(
		"CloudflareD1DocumentEarlyReadyMutation",
		mutate("ready' = authority", "ready' = TRUE"),
		config,
		"ReadyAfterDisclosure",
	);
	check(
		"CloudflareD1DocumentTimeoutMutation",
		mutate(
			String.raw`/\ phase' = "timedout" /\ response' = "unknown"
  /\ UNCHANGED <<pending, ready, applied, authority, started>>`,
			String.raw`/\ phase' = "timedout" /\ response' = "unknown" /\ pending' = FALSE
  /\ UNCHANGED <<ready, applied, authority, started>>`,
		),
		config,
		"TimedOutStillPending",
	);
	check(
		"CloudflareD1DocumentLateCommitWitness",
		model,
		`${config}\nINVARIANT NoLateCommit\n`,
		"NoLateCommit",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
