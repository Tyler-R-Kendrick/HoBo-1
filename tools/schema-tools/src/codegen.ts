import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureCueBinary, vetPackageFixtures } from "./cue.js";
import { cueDefinitions, emitCuePackage } from "./cue-ts.js";
import { discoverDataModelPackages, hydrateCueSchemas } from "./discover.js";
import {
	isJsonNumber,
	isJsonObject,
	type JsonObject,
	parseJsonObject,
} from "./json.js";
import { resolveFromModule } from "./parse.js";
import {
	type CodegenInvocation,
	type CodegenReport,
	type CueViolation,
	createCodegenReport,
	type DataModelPackage,
	type DriftEntry,
} from "./types.js";

async function runCommand(
	command: string,
	args: readonly string[],
	cwd?: string,
	env?: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; code: number }> {
	return new Promise((resolvePromise, reject) => {
		execFile(
			command,
			[...args],
			{
				cwd,
				encoding: "utf8",
				maxBuffer: 16 * 1024 * 1024,
				env,
			},
			(error, stdout, stderr) => {
				if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
					reject(new Error(`command not found: ${command}`));
					return;
				}
				const code = isJsonNumber(error?.code) ? error.code : error ? 1 : 0;
				resolvePromise({
					stdout: String(stdout),
					stderr: String(stderr),
					code,
				});
			},
		);
	});
}

function resolveBufBin(repoRoot: string): string | undefined {
	try {
		const requireLocal = createRequire(import.meta.url);
		const bufPackageJson = requireLocal.resolve("@bufbuild/buf/package.json");
		const bufBin = join(dirname(bufPackageJson), "bin", "buf");
		if (existsSync(bufBin)) return bufBin;
	} catch {}
	const candidates = [
		join(repoRoot, "node_modules", "@bufbuild", "buf", "bin", "buf"),
	];
	return candidates.find((candidate) => existsSync(candidate));
}

interface BufCommand {
	command: string;
	args: string[];
}

function resolveBufCommand(repoRoot: string): BufCommand {
	const bufBin = resolveBufBin(repoRoot);
	if (bufBin) {
		const platformPackage = `@bufbuild/buf-${process.platform}-${process.arch}`;
		const executable = process.platform === "win32" ? "buf.exe" : "buf";
		try {
			const command = createRequire(bufBin).resolve(
				`${platformPackage}/bin/${executable}`,
			);
			return { command, args: [] };
		} catch {}

		if (process.platform === "win32") {
			return { command: process.execPath, args: [bufBin] };
		}
		return { command: bufBin, args: [] };
	}
	return { command: "buf", args: [] };
}

async function listFilesRecursive(root: string): Promise<string[]> {
	if (!existsSync(root)) return [];
	const files: string[] = [];

	async function walk(directory: string): Promise<void> {
		const entries = await readdir(directory, { withFileTypes: true });
		for (const entry of entries.sort((left, right) =>
			left.name.localeCompare(right.name),
		)) {
			const absolute = join(directory, entry.name);
			if (entry.isDirectory()) {
				await walk(absolute);
			} else if (entry.isFile()) {
				files.push(absolute);
			}
		}
	}

	await walk(root);
	return files;
}

function pluginPathEnv(repoRoot: string): NodeJS.ProcessEnv {
	const moduleDir = dirname(resolveFromModule(import.meta.url));
	const bins = [
		join(moduleDir, "..", "node_modules", ".bin"),
		join(repoRoot, "node_modules", ".bin"),
	];
	const pathValue = [...bins, process.env.PATH ?? ""].join(delimiter);
	return { ...process.env, PATH: pathValue };
}

async function generatePackageProtos(
	pkg: DataModelPackage,
	invocation: CodegenInvocation,
	outputDir: string,
	env: NodeJS.ProcessEnv,
): Promise<void> {
	await mkdir(outputDir, { recursive: true });
	const buf = resolveBufCommand(invocation.repoRoot);
	const localTemplate = join(pkg.dataModelsDir, "buf.gen.yaml");
	const template = existsSync(localTemplate)
		? localTemplate
		: invocation.bufTemplate;
	const result = await runCommand(
		buf.command,
		[
			...buf.args,
			"generate",
			pkg.dataModelsDir,
			"--template",
			template,
			"-o",
			outputDir,
		],
		invocation.repoRoot,
		env,
	);
	if (result.code !== 0) {
		const message = result.stderr || result.stdout;
		const protoMatch = message.match(/([^\s:]+\.proto)/);
		throw new Error(
			protoMatch
				? `protobuf parse failed in ${protoMatch[1]}: ${message}`
				: message,
		);
	}
}

const CUE_RUNTIME_PACKAGE = "@hobo/core";
const CUE_RUNTIME_FILE = "cue.ts";

type CueRuntime = Readonly<{ importPath: string; vendored: boolean }>;

async function cueRuntime(pkg: DataModelPackage): Promise<CueRuntime> {
	const manifestPath = join(pkg.packageDir, "package.json");
	if (!existsSync(manifestPath))
		return { importPath: `${CUE_RUNTIME_PACKAGE}/cue`, vendored: false };
	const manifest = parseJsonObject(await readFile(manifestPath, "utf8"));
	if (manifest.name === CUE_RUNTIME_PACKAGE)
		return { importPath: "../../../cue.js", vendored: false };
	const dependencies = manifest.dependencies;
	const declared =
		isJsonObject(dependencies) && CUE_RUNTIME_PACKAGE in dependencies;
	return declared
		? { importPath: `${CUE_RUNTIME_PACKAGE}/cue`, vendored: false }
		: { importPath: "../cue.js", vendored: true };
}

async function exportsCueJsonSchema(pkg: DataModelPackage): Promise<boolean> {
	const manifestPath = join(pkg.packageDir, "package.json");
	if (!existsSync(manifestPath)) return false;
	const hobo = parseJsonObject(await readFile(manifestPath, "utf8")).hobo;
	return isJsonObject(hobo) && hobo.cueJsonSchema === true;
}

async function vendoredCueRuntime(): Promise<string> {
	const built = fileURLToPath(
		import.meta.resolve(`${CUE_RUNTIME_PACKAGE}/cue`),
	);
	const source = await readFile(
		join(dirname(dirname(built)), "src", CUE_RUNTIME_FILE),
		"utf8",
	);
	return `// Code generated by hobo-codegen from ${CUE_RUNTIME_PACKAGE}/cue. DO NOT EDIT.\n${source}`;
}

async function generatePackageCue(
	pkg: DataModelPackage,
	invocation: CodegenInvocation,
	outputDir: string,
): Promise<void> {
	await rm(outputDir, { recursive: true, force: true });
	const entries = await readdir(pkg.dataModelsDir, { recursive: true });
	if (!entries.some((entry) => entry.endsWith(".cue"))) return;
	const definitions = await cueDefinitions(
		invocation.repoRoot,
		pkg.dataModelsDir,
	);
	if (definitions.length === 0) return;
	await mkdir(outputDir, { recursive: true });
	const runtime = await cueRuntime(pkg);
	const files = await emitCuePackage(
		relative(invocation.repoRoot, pkg.dataModelsDir),
		definitions,
		runtime.importPath,
		{ jsonSchema: await exportsCueJsonSchema(pkg) },
	);
	if (runtime.vendored)
		await writeFile(
			join(outputDir, CUE_RUNTIME_FILE),
			await vendoredCueRuntime(),
		);
	for (const [name, content] of files) {
		await mkdir(dirname(join(outputDir, name)), { recursive: true });
		await writeFile(join(outputDir, name), content);
	}
}

async function compareTrees(
	expectedRoot: string,
	actualRoot: string,
	labelPrefix: string,
): Promise<DriftEntry[]> {
	const normalizeGeneratedText = (content: string) =>
		content.replace(/\r\n/g, "\n");
	const [expectedFiles, actualFiles] = await Promise.all([
		listFilesRecursive(expectedRoot),
		listFilesRecursive(actualRoot),
	]);
	const expectedRel = new Map(
		expectedFiles.map((file) => [
			relative(expectedRoot, file).replaceAll("\\", "/"),
			file,
		]),
	);
	const actualRel = new Map(
		actualFiles.map((file) => [
			relative(actualRoot, file).replaceAll("\\", "/"),
			file,
		]),
	);
	const drift: DriftEntry[] = [];

	for (const [rel, expectedPath] of [...expectedRel.entries()].sort(
		([a], [b]) => a.localeCompare(b),
	)) {
		const actualPath = actualRel.get(rel);
		if (!actualPath) {
			drift.push({ path: `${labelPrefix}/${rel}`, kind: "removed" });
			continue;
		}
		const [expectedContent, actualContent] = await Promise.all([
			readFile(expectedPath, "utf8"),
			readFile(actualPath, "utf8"),
		]);
		if (
			normalizeGeneratedText(expectedContent) !==
			normalizeGeneratedText(actualContent)
		) {
			drift.push({ path: `${labelPrefix}/${rel}`, kind: "changed" });
		}
		actualRel.delete(rel);
	}

	for (const [rel] of [...actualRel.entries()].sort(([a], [b]) =>
		a.localeCompare(b),
	)) {
		if (rel.endsWith("_pb.ts") || rel.startsWith("cue/")) {
			drift.push({ path: `${labelPrefix}/${rel}`, kind: "added" });
		}
	}

	return drift;
}

async function checkPackages<T>(
	packages: readonly DataModelPackage[],
	check: (pkg: DataModelPackage) => Promise<readonly T[]>,
): Promise<T[]> {
	const results: (readonly T[])[] = [];
	let next = 0;
	async function worker() {
		while (next < packages.length) {
			const index = next++;
			const pkg = packages[index];
			if (!pkg) throw new Error(`missing codegen package at index ${index}`);
			results[index] = await check(pkg);
		}
	}
	const workers = await Promise.allSettled([worker(), worker()]);
	for (const result of workers) {
		if (result.status === "rejected") throw result.reason;
	}
	return results.flat();
}

async function generateAll(
	packages: readonly DataModelPackage[],
	invocation: CodegenInvocation,
	write: boolean,
): Promise<{ drift: DriftEntry[]; cueViolations: CueViolation[] }> {
	const cueBinary = await ensureCueBinary(invocation.repoRoot);
	const cueViolations = await checkPackages(
		packages,
		async (pkg) => (await vetPackageFixtures(pkg, cueBinary)).violations,
	);
	if (cueViolations.length > 0) return { drift: [], cueViolations };
	const stagingRoot = write
		? undefined
		: await mkdtemp(join(tmpdir(), "hobo-codegen-check-"));
	const env = pluginPathEnv(invocation.repoRoot);
	env.GOMAXPROCS ??= "2";
	if (stagingRoot) env.NODE_COMPILE_CACHE ??= join(stagingRoot, ".node-cache");
	async function generate(pkg: DataModelPackage, output: string) {
		await generatePackageProtos(pkg, invocation, output, env);
		await generatePackageCue(pkg, invocation, join(output, "cue"));
	}
	if (stagingRoot === undefined) {
		for (const pkg of packages) await generate(pkg, pkg.generatedDir);
		return { drift: [], cueViolations };
	}
	try {
		const drift = await checkPackages(packages, async (pkg) => {
			const output = join(stagingRoot, pkg.name, "src", "_generated");
			await generate(pkg, output);
			return compareTrees(output, pkg.generatedDir, pkg.name);
		});
		return { drift, cueViolations };
	} finally {
		await rm(stagingRoot, { recursive: true, force: true });
	}
}

function resolvePackages(invocation: CodegenInvocation): DataModelPackage[] {
	const productionRoot = resolve(invocation.repoRoot, "packages");
	const discovered = discoverDataModelPackages(invocation.repoRoot, {
		packagesRoot:
			resolve(invocation.packagesRoot) === productionRoot
				? undefined
				: invocation.packagesRoot,
		filter: invocation.filter,
	});
	if (discovered.length === 0) {
		throw new Error(
			`no data-model packages found under ${invocation.packagesRoot}`,
		);
	}
	return discovered;
}

export async function runCodegen(
	invocation: CodegenInvocation,
): Promise<CodegenReport> {
	const started = Date.now();
	const packages = await hydrateCueSchemas(resolvePackages(invocation));
	const { cueViolations } = await generateAll(packages, invocation, true);
	const status = cueViolations.length > 0 ? "ERROR" : "CLEAN";
	return createCodegenReport({
		status,
		cueViolations,
		durationMs: Date.now() - started,
	});
}

export async function checkCodegen(
	invocation: CodegenInvocation,
): Promise<CodegenReport> {
	const started = Date.now();
	const packages = await hydrateCueSchemas(resolvePackages(invocation));
	const { drift, cueViolations } = await generateAll(
		packages,
		invocation,
		false,
	);
	let status: "CLEAN" | "DRIFT" | "ERROR" = "CLEAN";
	if (cueViolations.length > 0) status = "ERROR";
	else if (drift.length > 0) status = "DRIFT";
	return createCodegenReport({
		status,
		drift,
		cueViolations,
		durationMs: Date.now() - started,
	});
}

export async function sha256Directory(root: string): Promise<string> {
	const files = await listFilesRecursive(root);
	const hash = createHash("sha256");
	for (const file of files) {
		hash.update(relative(root, file));
		hash.update(await readFile(file));
	}
	return hash.digest("hex");
}

export async function writeManifest(
	path: string,
	content: JsonObject,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `${JSON.stringify(content, null, 2)}\n`);
}

export async function preflightBuf(
	invocation: CodegenInvocation,
): Promise<void> {
	if (!existsSync(invocation.bufTemplate)) {
		throw new Error(`buf template missing: ${invocation.bufTemplate}`);
	}
	await ensureCueBinary(invocation.repoRoot);
}
