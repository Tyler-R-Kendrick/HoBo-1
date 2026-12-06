import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { builtDistModuleUrl } from "./published-dist.js";

export function runPublishedAdapterFixture(
	fixture: URL,
	entry: string,
): string {
	return execFileSync(
		process.execPath,
		[fileURLToPath(fixture), builtDistModuleUrl(entry)],
		{
			encoding: "utf8",
			timeout: 15_000,
		},
	);
}
