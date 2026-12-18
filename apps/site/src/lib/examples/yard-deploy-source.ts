import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { YardDeploySource } from "./yard-deploy-source-contract.js";

export type { YardDeploySource } from "./yard-deploy-source-contract.js";
export { yardDeployByTarget } from "./yard-deploy-source-contract.js";

export function examplesWorkspaceRoot(): string {
	let directory = path.dirname(fileURLToPath(import.meta.url));
	while (!existsSync(path.join(directory, "pnpm-workspace.yaml"))) {
		const parent = path.dirname(directory);
		if (directory === parent)
			throw new Error("Cannot locate the Examples workspace.");
		directory = parent;
	}
	return directory;
}

const DEPLOY_FILE = /^(?<targetId>[a-z0-9]+(?:-[a-z0-9]+)*)\.deploy\.ts$/u;

export async function loadYardDeploySources(
	repoRoot = examplesWorkspaceRoot(),
): Promise<readonly YardDeploySource[]> {
	const yardsRoot = path.join(repoRoot, "examples", "try-site", "yards");
	const entries = await readdir(yardsRoot);
	const sources: YardDeploySource[] = [];
	for (const name of entries.sort()) {
		const targetId = DEPLOY_FILE.exec(name)?.groups?.targetId;
		if (!targetId) continue;
		const sourcePath = `examples/try-site/yards/${name}`;
		const source = await readFile(path.join(yardsRoot, name), "utf8");
		sources.push({
			targetId,
			sourcePath,
			moduleSpecifier: `./yards/${name.replace(/\.ts$/u, ".js")}`,
			source: source.endsWith("\n") ? source : `${source}\n`,
		});
	}
	return sources;
}
