import { parseArgs } from "node:util";

export function reviewMoveReturn(evidence: {
	fenced?: boolean;
	destinationWrites?: string;
	lastCommitted?: string;
	sourceSnapshot?: string;
	destinationSnapshot?: string;
}) {
	if (!evidence.fenced)
		return { action: "hold", reason: "writers-not-fenced" } as const;

	const last = evidence.lastCommitted ?? "";
	if (!/^sha256:[a-f0-9]{64}$/u.test(last)) {
		return { action: "hold", reason: "last-commit-unverified" } as const;
	}
	if (
		evidence.destinationWrites === "none" &&
		evidence.sourceSnapshot === last
	) {
		return { action: "review-source-return", lastCommitted: last } as const;
	}
	if (
		evidence.destinationWrites === "observed" &&
		evidence.destinationSnapshot === last
	) {
		return {
			action: "review-destination-recovery",
			lastCommitted: last,
		} as const;
	}
	return {
		action: "hold",
		reason: "writer-or-snapshot-state-unverified",
	} as const;
}

if (import.meta.main) {
	const { values } = parseArgs({
		options: {
			fenced: { type: "boolean" },
			destinationWrites: { type: "string" },
			lastCommitted: { type: "string" },
			sourceSnapshot: { type: "string" },
			destinationSnapshot: { type: "string" },
		},
	});
	const decision = reviewMoveReturn(values);
	console.log(JSON.stringify(decision));
	process.exitCode = decision.action === "hold" ? 1 : 0;
}
