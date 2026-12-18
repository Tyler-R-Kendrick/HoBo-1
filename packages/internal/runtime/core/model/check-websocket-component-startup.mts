import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "WebSocketComponentStartup.tla"), "utf8");
const config = readFileSync(
	join(root, "WebSocketComponentStartup.cfg"),
	"utf8",
);
const scratch = mkdtempSync(join(tmpdir(), "hobo-websocket-startup-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "WebSocketComponentStartup");

try {
	check("WebSocketComponentStartup", model, config);
	check(
		"WebSocketStartupAdmissionMutation",
		mutate(
			String.raw`/\ enabled /\ state # "starting" /\ ~session`,
			String.raw`/\ enabled /\ ~session`,
		),
		config,
		"NoAdmissionDuringStartup",
	);
	check(
		"WebSocketStartupFenceMutation",
		mutate(
			String.raw`state' = "unknown" /\ enabled' = FALSE`,
			String.raw`state' = "unknown" /\ enabled' = TRUE`,
		),
		config,
		"FailedHostUnavailable",
	);
	for (const witness of [
		"WitnessStarted",
		"WitnessTimeout",
		"WitnessOccupied",
	]) {
		check(
			`WebSocketStartup${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
