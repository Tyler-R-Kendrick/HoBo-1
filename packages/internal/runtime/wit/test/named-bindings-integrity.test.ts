import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execute = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const loader = fileURLToPath(
	new URL("../../../../../scripts/lib/ts-loader.mts", import.meta.url),
);

it("refuses a canonical interface that no longer matches the pinned digest", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-named-wit-integrity-"));
	try {
		await mkdir(join(directory, "src"));
		await mkdir(join(directory, "wit/deps"), { recursive: true });
		for (const file of [
			"named-bindings.ts",
			"index.ts",
			"json.ts",
			"wit-gen.ts",
		])
			await cp(join(root, "src", file), join(directory, "src", file));
		await cp(join(root, "wit-lock.json"), join(directory, "wit-lock.json"));
		await cp(
			join(root, "wit/deps/hobo-job"),
			join(directory, "wit/deps/hobo-job"),
			{ recursive: true },
		);
		await writeFile(join(directory, "package.json"), '{"type":"module"}');
		const driver = join(directory, "check.mjs");
		await writeFile(
			driver,
			`import { appendFile } from 'node:fs/promises';
import { renderNamedBindleImports } from './src/named-bindings.ts';
const binding = [{name:'worker',kind:'job'}];
if (!renderNamedBindleImports(binding).includes('import %worker')) throw new Error('valid pin failed');
await appendFile(new URL('./wit/deps/hobo-job/hobo-job.wit', import.meta.url), '\\n');
try { renderNamedBindleImports(binding); throw new Error('tampered input accepted'); }
catch (error) { if (!String(error).includes('canonical_digest_mismatch')) throw error; }
console.log('digest-checked');
`,
		);
		const result = await execute(
			process.execPath,
			["--import", pathToFileURL(loader).href, driver],
			{ cwd: directory, timeout: 30_000 },
		);
		expect(result.stdout).toContain("digest-checked");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
