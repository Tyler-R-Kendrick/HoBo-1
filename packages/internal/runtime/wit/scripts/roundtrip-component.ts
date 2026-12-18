/* oxlint-disable anti-slop/no-unknown-parameters */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	extractWitContract,
	loadToolchainLock,
	verifyVendoredWit,
} from "../src/index.js";
import { jcoExecutable, stageHoboSdkWitRoot } from "../src/wit-gen.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const exec = promisify(execFile);
export async function verifyComponentWorld(): Promise<{
	imports: number;
	exports: number;
}> {
	const lock = await loadToolchainLock(join(root, "wit-lock.json"));
	await verifyVendoredWit(lock, root);
	const source = await readFile(join(root, "wit", "hobo-sdk.wit"), "utf8");
	const declared = extractWitContract(source);
	const scratch = await mkdtemp(
		join(tmpdir(), "hobo-wit-component-roundtrip-"),
	);
	let staged: string | undefined;
	try {
		staged = await stageHoboSdkWitRoot();
		const core = join(scratch, "dummy.core.wasm");
		const component = join(scratch, "dummy.component.wasm");
		await exec(
			process.execPath,
			[
				jcoExecutable(),
				"embed",
				"--dummy",
				"--wit",
				staged,
				"--world-name",
				"sdk",
				"-o",
				core,
			],
			{ cwd: root },
		);
		await exec(
			process.execPath,
			[jcoExecutable(), "new", core, "-o", component],
			{
				cwd: root,
			},
		);
		const output = await exec(
			process.execPath,
			[jcoExecutable(), "wit", component],
			{
				cwd: root,
			},
		);
		const extracted = extractWitContract(output.stdout);
		const expectedImports = [...declared.imports].sort();
		const actualImports = [...extracted.imports].sort();
		const expectedExports = [...declared.exports].sort();
		const actualExports = [...extracted.exports].sort();
		if (
			JSON.stringify(expectedImports) !== JSON.stringify(actualImports) ||
			JSON.stringify(expectedExports) !== JSON.stringify(actualExports)
		)
			throw new Error(
				`wit.component_world_mismatch: ${JSON.stringify({ expectedImports, actualImports, expectedExports, actualExports })}`,
			);
		return { imports: actualImports, exports: actualExports };
	} finally {
		if (staged) await rm(staged, { recursive: true, force: true });
		await rm(scratch, { recursive: true, force: true });
	}
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
	verifyComponentWorld()
		.then((result) =>
			console.log(
				`component world matches (${result.imports.length} imports, ${result.exports.length} exports)`,
			),
		)
		.catch((error: unknown) => {
			console.error(error);
			process.exitCode = 1;
		});
}
/* oxlint-enable anti-slop/no-unknown-parameters */
