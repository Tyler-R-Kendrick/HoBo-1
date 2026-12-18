import { readFileSync } from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";

const coreWorkerBoundaryModules = new Set([
	"async-boundary",
	"code-unit-order",
	"worker-boundary",
]);
const coreDist = dirname(
	createRequire(import.meta.url).resolve("@hobo/iac-alchemy/worker-boundary"),
);

export function workerModuleSource(name: string): string {
	if (coreWorkerBoundaryModules.has(name))
		return readFileSync(join(coreDist, `${name}.js`), "utf8");
	return stripTypeScriptTypes(
		readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8"),
		{ mode: "transform" },
	).replaceAll('"@hobo/iac-alchemy/worker-boundary"', '"./worker-boundary.js"');
}
