import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DEFAULT_CI_PROJECT_PATH } from "../relay-routing.js";
import { parseRunnerRouting, type RunnerRouting } from "../runner-routing.js";
export const DEFAULT_CAPACITY_VOLATILITY_MB = 1024;
export const DEFAULT_TRUNK_HEADROOM_FLEET_DEFER_MS = 45_000;
export const DEFAULT_FLEET_MIN_FREE_RUNNERS = 1;
export const DEFAULT_ROUTING_STALL_MS = 10 * 60_000;
export const DEFAULT_SELF_UPDATE_INTERVAL_HOURS = 3;

export type BoxRoutingPolicy = Readonly<{
	policy: RunnerRouting;
	path: string;
}>;

/** The one part of `.hobo/ci.json` the box reads; the rest is not its business. */
const Document = z.object({ runnerRouting: z.json().optional() });

export function readBoxRoutingPolicy(checkoutRoot: string): BoxRoutingPolicy {
	const path = join(checkoutRoot, DEFAULT_CI_PROJECT_PATH);
	if (!existsSync(path)) throw new Error(`missing box routing policy: ${path}`);
	let document: z.infer<typeof Document>;
	try {
		document = Document.parse(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		throw new Error(`invalid ${DEFAULT_CI_PROJECT_PATH}: not a JSON object`);
	}
	if (document.runnerRouting === undefined)
		throw new Error(`missing runnerRouting in ${path}`);
	const policy = parseRunnerRouting(document.runnerRouting);
	if (!policy)
		throw new Error(
			`invalid runnerRouting in ${DEFAULT_CI_PROJECT_PATH}: see schema/ci-project.schema.json`,
		);
	return { policy, path };
}

export function boxFleetLabels(
	policy: RunnerRouting,
	trunkSlots: number,
): readonly string[] {
	return trunkSlots > 0
		? [policy.labels.fleet, policy.labels.trunk]
		: [policy.labels.fleet];
}
