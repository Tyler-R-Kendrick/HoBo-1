import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import {
	defaultCatalogRoot,
	exactPatternMatches,
	loadPatternCatalog,
	type PatternCatalog,
} from "./catalog.js";
import { PatternParseError } from "./parse.js";
import { fillTemplate } from "./render.js";

export const CLI_STARTER_IDS = [
	"starter.cli.todo",
	"starter.cli.api",
	"starter.cli.agent",
	"starter.cli.fullstack",
] as const;
export type CliStarterId = (typeof CLI_STARTER_IDS)[number];

export function isCliStarterId(value: string): value is CliStarterId {
	return CLI_STARTER_IDS.some((id) => id === value);
}

export function resolveCliStarterId(
	name: string,
	catalog: PatternCatalog = loadPatternCatalog(),
): CliStarterId | undefined {
	const matches = exactPatternMatches(catalog.patterns, name);
	const id = matches.length === 1 ? matches[0]?.id : undefined;
	return id !== undefined && isCliStarterId(id) ? id : undefined;
}

function details(template: CliStarterId) {
	switch (template) {
		case "starter.cli.todo":
			return {
				runtimeName: "Todo",
				resourceName: "todoStore",
				route: "/todos",
				seedKey: "first-task",
				message: "Track a first HoBo task",
			};
		case "starter.cli.api":
			return {
				runtimeName: "Api",
				resourceName: "apiStore",
				route: "/api/hello",
				seedKey: "hello",
				message: "Hello from HoBo",
			};
		case "starter.cli.agent":
			return {
				runtimeName: "Agent",
				resourceName: "agentStore",
				route: "/agent/run",
				seedKey: "first-run",
				message: "Agent handler ready",
			};
		case "starter.cli.fullstack":
			return {
				runtimeName: "Fullstack",
				resourceName: "fullstackStore",
				route: "/app",
				seedKey: "home",
				message: "Fullstack shell ready",
			};
	}
}

function walkFiles(dir: string, base = dir): string[] {
	const out: string[] = [];
	if (!existsSync(dir)) return out;
	for (const name of readdirSync(dir).sort()) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) {
			out.push(...walkFiles(full, base));
		} else {
			out.push(relative(base, full).replaceAll("\\", "/"));
		}
	}
	return out;
}

export function renderCliStarterFiles(input: {
	readonly name: string;
	readonly template: CliStarterId;
}): Map<string, string> {
	if (!isCliStarterId(input.template)) {
		throw new PatternParseError(`unknown starter id ${input.template}`);
	}
	const root = join(
		defaultCatalogRoot(),
		...input.template.split("."),
		"project",
	);
	if (!existsSync(root)) {
		throw new PatternParseError(`catalog starter tree missing ${root}`);
	}
	const params = {
		name: input.name,
		template: input.template,
		...details(input.template),
	};
	const files = new Map<string, string>();
	const shared = join(defaultCatalogRoot(), "starter", "cli", "shared");
	const sources = new Map<string, string>();
	for (const directory of [shared, root]) {
		for (const rel of walkFiles(directory))
			sources.set(rel, join(directory, rel));
	}
	for (const [rel, source] of [...sources].sort(([a], [b]) =>
		a < b ? -1 : a > b ? 1 : 0,
	)) {
		const dest = rel
			.replace(/\.tpl$/u, "")
			.replace(/^seed\//u, "src/_generated/");
		files.set(dest, fillTemplate(readFileSync(source, "utf8"), params));
	}
	return files;
}
