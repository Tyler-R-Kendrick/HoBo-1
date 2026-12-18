import { testWindow } from "./app-directory.js";

export type ExecutionMode = "simulation" | "browser" | "emulator" | "live";

export type ExecutionEvidence = Readonly<{
	mode: ExecutionMode;
	availability: "available" | "credential-required" | "unsupported";
	run?: Readonly<{
		url: string;
		revision: string;
		target: string;
		checked: string;
		outcome: "passed" | "failed";
	}>;
}>;

export const executionModeLabels = {
	simulation: "Simulation",
	browser: "Runs in this browser",
	emulator: "Local emulator",
	live: "Live target",
} satisfies Record<ExecutionMode, string>;

export function executionEvidenceLabel(
	evidence: ExecutionEvidence,
	now: number,
) {
	if (evidence.availability === "unsupported") return "Unsupported";
	if (evidence.availability === "credential-required")
		return "Credentials required";
	if (evidence.mode !== "live") return executionModeLabels[evidence.mode];
	const run = evidence.run;
	return run?.outcome === "passed" &&
		/^https:\/\/[^\s/]+\/[^\s]+$/u.test(run.url) &&
		/^[a-f0-9]{40}$/u.test(run.revision) &&
		run.target.trim().length > 0 &&
		testWindow(run.checked, now)
		? "Live verified"
		: "Live unverified";
}
