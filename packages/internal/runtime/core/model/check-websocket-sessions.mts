import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "WebSocketSessions.tla"), "utf8");
const config = readFileSync(join(root, "WebSocketSessions.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-websocket-sessions-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "WebSocketSessions");

try {
	check("WebSocketSessions", model, config);
	check(
		"WebSocketSessionsStaleDetach",
		mutate(
			String.raw`/\ h = active
             /\ badDetach'`,
			String.raw`/\ h \in Handles
             /\ badDetach'`,
		),
		config,
		"NoStaleDetach",
	);
	check(
		"WebSocketSessionsStaleDispatch",
		mutate(
			String.raw`/\ ~dispatched /\ owner = active`,
			String.raw`/\ ~dispatched`,
		),
		config,
		"NoStaleDispatch",
	);
	check(
		"WebSocketSessionsTimeoutSlot",
		mutate(
			String.raw`/\ phase = "pending" /\ phase' = "unknown"
           /\ UNCHANGED <<active, used, subscribed, owner, slot, dispatched, settled, misrouted, badDetach, confirmed>>`,
			String.raw`/\ phase = "pending" /\ phase' = "unknown" /\ slot' = FALSE
           /\ UNCHANGED <<active, used, subscribed, owner, dispatched, settled, misrouted, badDetach, confirmed>>`,
		),
		config,
		"TimeoutRetainsSlot",
	);
	check(
		"WebSocketSessionsUnconfirmedMutation",
		mutate(
			String.raw`IF phase = "pending" /\ confirmed THEN "accepted" ELSE "unknown"`,
			`IF phase = "pending" THEN "accepted" ELSE "unknown"`,
		),
		config,
		"AcceptedWithConfirmation",
	);
	for (const witness of ["WitnessReuse", "WitnessTimeout", "WitnessAccepted"]) {
		check(
			`WebSocketSessions${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
