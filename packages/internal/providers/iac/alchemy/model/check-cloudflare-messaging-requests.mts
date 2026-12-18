import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(
	join(root, "CloudflareMessagingRequests.tla"),
	"utf8",
);
const config = readFileSync(
	join(root, "CloudflareMessagingRequests.cfg"),
	"utf8",
);
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-cloudflare-messaging-requests-model-"),
);

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "CloudflareMessagingRequests");

try {
	check("CloudflareMessagingRequests", model, config);
	check(
		"CloudflareMessagingRequestsCapacityMutation",
		mutate(String.raw`/\ Cardinality(occupied) < 1`, String.raw`/\ TRUE`),
		config,
		"SharedCapacity",
	);
	check(
		"CloudflareMessagingRequestsTimeoutMutation",
		mutate(
			String.raw`/\ UNCHANGED <<alive, occupied, leaked, bindingCurrent, stale, staleDispatch>>`,
			String.raw`/\ occupied' = occupied \ {r} /\ UNCHANGED <<alive, leaked, bindingCurrent, stale, staleDispatch>>`,
		),
		config,
		"InFlightReserved",
	);
	check(
		"CloudflareMessagingRequestsDisclosureMutation",
		mutate(
			String.raw`/\ phase[r] = "complete" /\ r \in alive /\ bindingCurrent`,
			String.raw`/\ phase[r] = "complete" /\ bindingCurrent`,
		),
		config,
		"NoRetiredDisclosure",
	);
	check(
		"CloudflareMessagingRequestsBindingMutation",
		mutate(
			String.raw`/\ phase[r] = "complete" /\ r \in alive /\ bindingCurrent`,
			String.raw`/\ phase[r] = "complete" /\ r \in alive`,
		),
		config,
		"NoStaleDisclosure",
	);
	check(
		"CloudflareMessagingRequestsDispatchMutation",
		mutate(
			String.raw`/\ r \in alive /\ phase[r] = "idle" /\ bindingCurrent`,
			String.raw`/\ r \in alive /\ phase[r] = "idle"`,
		),
		config,
		"NoStaleDispatch",
	);
	check(
		"CloudflareMessagingRequestsWitness",
		model,
		`${config}\nINVARIANT NeverDisclosed\n`,
		"NeverDisclosed",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
