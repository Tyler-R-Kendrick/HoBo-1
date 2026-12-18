import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const manifest = createRequire(import.meta.url).resolve("tsrs/package.json");
const cli = join(dirname(manifest), "bin", "tsrs");

export function compileFixture(config: string, noEmit = false): void {
	execFileSync(
		process.execPath,
		[cli, "--project", config, ...(noEmit ? ["--noEmit"] : [])],
		{
			cwd: dirname(config),
			stdio: ["ignore", "inherit", "inherit"],
		},
	);
}
