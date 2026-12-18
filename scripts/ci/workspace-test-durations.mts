import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isObject, type Json } from "../lib/pins-json.ts";

export function buildsCliWorkspace(file: string): boolean {
	return (
		file === "test/mcp-cold-start.test.ts" ||
		file === "test/evals/owner-ceremony-smoke.eval.test.ts"
	);
}

export type WorkspaceDurationTable = Readonly<{
	defaultSeconds: number;
	seconds: ReadonlyMap<string, number>;
	queueMinimums?: ReadonlyMap<string, number>;
}>;

const HERE = dirname(fileURLToPath(import.meta.url));
const DURATION_PATH = join(HERE, "workspace-test-durations.json");

const tagOf = Object.prototype.toString;

let cached: WorkspaceDurationTable | undefined;

function isPositiveSeconds(value: Json | undefined): value is number {
	if (tagOf.call(value) !== "[object Number]") return false;
	const seconds = value as number;
	return Number.isFinite(seconds) && seconds > 0;
}

function parseDurationTable(text: string): WorkspaceDurationTable {
	const parsed = JSON.parse(text) as Json;
	if (!isObject(parsed)) {
		throw new Error("workspace-test-durations: root must be an object");
	}
	const defaultSeconds = isPositiveSeconds(parsed.defaultSeconds)
		? parsed.defaultSeconds
		: 30;
	const seconds = new Map<string, number>();
	const queueMinimums = new Map<string, number>();
	if (isObject(parsed.queueMinimums)) {
		for (const [key, value] of Object.entries(parsed.queueMinimums)) {
			if (isPositiveSeconds(value)) queueMinimums.set(key, value);
		}
	}
	for (const [key, value] of Object.entries(parsed)) {
		if (key.startsWith("_") || key === "defaultSeconds" || key === "measuredAt")
			continue;
		if (key === "sourceRun") continue;
		if (!isPositiveSeconds(value)) continue;
		seconds.set(key, value);
	}
	return { defaultSeconds, seconds, queueMinimums };
}

export function loadWorkspaceDurations(
	path = DURATION_PATH,
): WorkspaceDurationTable {
	if (path === DURATION_PATH && cached) return cached;
	const table = parseDurationTable(readFileSync(path, "utf8"));
	if (path === DURATION_PATH) cached = table;
	return table;
}

const commandDurations = new Map<string, ReadonlyMap<string, number>>();

export function commandTestSeconds(dir: string): ReadonlyMap<string, number> {
	const cached = commandDurations.get(dir);
	if (cached) return cached;
	const file =
		dir === "apps/cli"
			? "cli-shard-seconds.json"
			: dir === "packages/internal/core/codegen"
				? "codegen-shard-seconds.json"
				: "commands-shard-seconds.json";
	const seconds = loadWorkspaceDurations(join(HERE, file)).seconds;
	commandDurations.set(dir, seconds);
	return seconds;
}

export function workspaceTestSeconds(
	dir: string,
	table: WorkspaceDurationTable = loadWorkspaceDurations(),
): number {
	return table.seconds.get(dir) ?? table.defaultSeconds;
}
