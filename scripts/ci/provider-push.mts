import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { diffRootFileReader, type ReadRootFile } from "./affected-lanes.mts";
import {
	changedFiles,
	type Lane,
	loadLanes,
	matchesLaneInputs,
	providerInputs,
} from "./ci-lanes.mts";

export function skipProviderPush(
	lane: Lane | undefined,
	changed: readonly string[] | null,
	read: ReadRootFile,
): boolean {
	return Boolean(
		lane &&
			changed &&
			matchesLaneInputs(lane, changed) &&
			!matchesLaneInputs(lane, changed, providerInputs(changed, read)),
	);
}

function skipCurrentPush(): boolean {
	const base = process.env.PUSH_BASE;
	if (process.env.GITHUB_EVENT_NAME !== "push" || !base) return false;
	const parent = spawnSync("git", ["rev-parse", "--verify", "HEAD^1"], {
		encoding: "utf8",
	});
	if (parent.status !== 0 || parent.stdout.trim() !== base) return false;
	const lane = loadLanes().find(({ id }) => id === process.env.GITHUB_JOB);
	return skipProviderPush(lane, changedFiles(base), diffRootFileReader(base));
}

if (
	import.meta.url === `file://${process.argv[1]}` &&
	process.env.GITHUB_OUTPUT &&
	skipCurrentPush()
) {
	console.log("Only root verification inputs matched this provider.");
	appendFileSync(process.env.GITHUB_OUTPUT, "skip=true\n");
}
