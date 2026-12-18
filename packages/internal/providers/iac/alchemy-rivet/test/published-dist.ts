import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageDir = fileURLToPath(new URL("../", import.meta.url));

export function builtDistModuleUrl(entry: string): string {
	const compiled = join(packageDir, "dist", entry);
	if (!existsSync(compiled))
		throw new Error(
			`${compiled} is missing; run \`pnpm --filter @hobo/iac-alchemy-rivet build\` first`,
		);
	return pathToFileURL(compiled).href;
}
