import { createHash, randomUUID } from "node:crypto";
import type { ObservationRow } from "./_generated/cue/mcp_observations/types.js";
import type { AuthDecisionEvent } from "./auth.js";

export function auditWindow(clock: () => number) {
	const id = randomUUID();
	let seq = 0;
	const entries: { expires: number; row: ObservationRow }[] = [];
	function prune() {
		const now = clock();
		while (entries.length && entries[0].expires <= now) entries.shift();
	}
	function append(event: AuthDecisionEvent) {
		prune();
		if (entries.length >= 250) entries.shift();
		entries.push({
			expires: clock() + 900000,
			row: {
				seq: ++seq,
				observedAtMs: Date.parse(event.time),
				state: event.data.effect === "allow" ? "allowed" : "denied",
				evidence: createHash("sha256")
					.update(JSON.stringify(event))
					.digest("hex"),
			},
		});
	}
	function page(after: number) {
		prune();
		const first = entries[0]?.row.seq ?? seq + 1;
		if (after && (after < first - 1 || after >= seq)) return;
		const start = after ? after - first + 1 : 0;
		return {
			rows: entries.slice(start, start + 25).map(({ row }) => row),
			more: entries.length > start + 25,
		};
	}
	return { id, append, page };
}
