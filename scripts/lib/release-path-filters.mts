import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const RELEASE_PATHS_LANE = "scripts/ci/lanes/release-contract.json";

export function parseReleasePathFilters(laneJson: string): string[] {
	const lane: { paths?: readonly string[] } = JSON.parse(laneJson);
	const paths = lane.paths ?? [];
	if (paths.length === 0 || paths.some((entry) => entry.length === 0)) {
		throw new Error(`${RELEASE_PATHS_LANE} lists no release paths`);
	}
	return [...paths];
}

export function loadReleasePathFilters(repoRoot: string): string[] {
	return parseReleasePathFilters(
		readFileSync(join(repoRoot, RELEASE_PATHS_LANE), "utf8"),
	);
}

export function parseReleasePagesPathFilters(
	workflowYaml: string,
	laneJson: string,
): string[] {
	const filters: string[] = [];
	for (const key of [
		"RELEASE_PAGES_SPARSE_PATHS",
		"RELEASE_PAGES_MATERIALIZE_PATHS",
	]) {
		const marker = `  ${key}: |`;
		const start = workflowYaml.indexOf(`\n${marker}\n`);
		if (start < 0) return ["**"];
		const after = workflowYaml.slice(start + marker.length + 2);
		const entries: string[] = [];
		for (const line of after.split("\n")) {
			if (!line.startsWith("    ")) break;
			const entry = line.trim();
			if (!entry) continue;
			if (
				!/^[A-Za-z0-9._/-]+$/u.test(entry) ||
				entry.startsWith("/") ||
				entry.split("/").includes("..")
			)
				return ["**"];
			entries.push(`${entry}/**`);
		}
		if (entries.length === 0) return ["**"];
		filters.push(...entries);
	}
	try {
		return [...parseReleasePathFilters(laneJson), ...filters];
	} catch {
		return ["**"];
	}
}

export function loadReleasePagesPathFilters(repoRoot: string): string[] {
	const workflowYaml = readFileSync(
		join(repoRoot, ".github/workflows/release-hobo.yml"),
		"utf8",
	);
	const lanePath = join(repoRoot, RELEASE_PATHS_LANE);
	const laneJson = existsSync(lanePath) ? readFileSync(lanePath, "utf8") : "";
	return parseReleasePagesPathFilters(workflowYaml, laneJson);
}

export function pathMatchesReleaseHoboFilter(
	filePath: string,
	filter: string,
): boolean {
	const file = filePath.replace(/^\.\//, "").replace(/\\/g, "/");
	if (filter.endsWith("/**")) {
		const prefix = filter.slice(0, -3);
		return file === prefix || file.startsWith(`${prefix}/`);
	}
	if (filter.includes("*")) {
		const escaped = filter
			.replace(/[.+^${}()|[\]\\]/g, "\\$&")
			.replace(/\*\*/g, "<<GLOBSTAR>>")
			.replace(/\*/g, "[^/]*")
			.replace(/<<GLOBSTAR>>/g, ".*");
		return new RegExp(`^${escaped}$`).test(file);
	}
	return file === filter;
}

export function anyPathMatchesReleaseHoboFilters(
	changedPaths: readonly string[],
	filters: readonly string[],
): boolean {
	return changedPaths.some((file) =>
		filters.some((filter) => pathMatchesReleaseHoboFilter(file, filter)),
	);
}
