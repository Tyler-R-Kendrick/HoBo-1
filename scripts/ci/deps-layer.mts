import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import {
	access,
	lstat,
	readdir,
	readFile,
	readlink,
	realpath,
	rm,
	stat,
	symlink,
	unlink,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	isWorkspaceContainer,
	packageDirsByName,
	readWorkspaceGlobs,
} from "../lib/workspace-packages.mts";

const command = process.argv[2];
const payload = process.env.HOBO_CI_DEPS_PAYLOAD ?? "/opt/hobo-deps";
const root = process.cwd();

async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

async function payloadNodeModules(): Promise<readonly string[]> {
	if (!(await exists(payload))) return [];
	const found: string[] = [];
	const visit = async (directory: string): Promise<void> => {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (!entry.isDirectory()) continue;
			if (entry.name === "node_modules") found.push(path);
			else await visit(path);
		}
	};
	await visit(payload);
	return found;
}

async function repairWorkspaceLinks(directory: string): Promise<void> {
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			await repairWorkspaceLinks(path);
			continue;
		}
		if (!entry.isSymbolicLink()) continue;
		const target = await readlink(path);
		if (isAbsolute(target)) continue;
		const resolved = resolve(dirname(path), target);
		const relativeTarget = relative(payload, resolved);
		if (
			!relativeTarget ||
			relativeTarget.startsWith("..") ||
			isAbsolute(relativeTarget) ||
			relativeTarget.split(sep).includes("node_modules")
		)
			continue;
		await unlink(path);
		await symlink(join(root, relativeTarget), path);
	}
}

async function payloadLayerKey(): Promise<string | undefined> {
	const marker = join(payload, ".hobo-ci-deps-key");
	if (!(await exists(marker))) return undefined;
	return (await readFile(marker, "utf8")).trim() || undefined;
}

async function resolveLayerKey(): Promise<string | undefined> {
	const fromEnv = process.env.HOBO_CI_DEPS_LAYER?.trim();
	if (fromEnv) return fromEnv;
	return payloadLayerKey();
}

const PACKAGE_ROOTS = ["packages", "apps", "tools"] as const;

function packageContainers(): readonly string[] {
	const globs = readWorkspaceGlobs(root);
	return PACKAGE_ROOTS.filter(
		(container) =>
			isWorkspaceContainer(container, globs) &&
			existsSync(join(root, container)),
	);
}

async function collapsePackageNodeModules(): Promise<number> {
	let collapsed = 0;
	const visit = async (directory: string): Promise<void> => {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const path = join(directory, entry.name);
			if (entry.name === "node_modules") {
				const metadata = await lstat(path);
				if (metadata.isSymbolicLink()) continue;
				const relativePath = relative(root, path);
				const payloadPath = join(payload, relativePath);
				if (!(await exists(payloadPath))) continue;
				const payloadStat = await lstat(payloadPath);
				if (!payloadStat.isSymbolicLink() && !payloadStat.isDirectory())
					continue;
				await rm(path, { recursive: true, force: true });
				const target = await realpath(payloadPath);
				await symlink(target, path, "dir");
				collapsed += 1;
				continue;
			}
			await visit(path);
		}
	};
	for (const container of packageContainers())
		await visit(join(root, container));
	return collapsed;
}

async function linkPayload(): Promise<void> {
	const layer = await resolveLayerKey();
	if (!layer) return;
	if (layer !== (await expectedKey()) || layer !== (await payloadLayerKey())) {
		console.log("Ignoring a mounted dependency layer with a different key");
		return;
	}
	process.env.HOBO_CI_DEPS_LAYER = layer;
	const collapsed = await collapsePackageNodeModules();
	if (collapsed > 0) {
		console.error(
			`deps layer collapsed ${collapsed} package node_modules director${collapsed === 1 ? "y" : "ies"} to payload symlinks`,
		);
	}
	for (const source of await payloadNodeModules()) {
		const destination = join(root, relative(payload, source));
		if (!(await exists(dirname(destination)))) continue;
		await rm(destination, { recursive: true, force: true });
		await symlink(source, destination, "dir");
	}
	await repairWorkspaceLinks(payload);
}

async function expectedKey(): Promise<string> {
	const injected = process.env.HOBO_CI_DEPS_EXPECTED_KEY;
	if (injected) return injected;
	const platform = `linux/${process.arch === "x64" ? "amd64" : process.arch}`;
	const { depsKeyForRoot } = await import("../lib/deps-key.mts");
	return depsKeyForRoot(root, platform);
}

type Match =
	| Readonly<{ match: true }>
	| Readonly<{ match: false; reason: string }>;

function miss(reason: string): Match {
	return { match: false, reason };
}

const PNPM_VIRTUAL_STORE = /"virtualStoreDir"\s*:\s*"\.pnpm"/;

async function matches(expected: string): Promise<Match> {
	const actual = await resolveLayerKey();
	if (!actual || actual !== expected) return miss("job-key-mismatch");
	process.env.HOBO_CI_DEPS_LAYER = actual;
	const step = async <T,>(reason: string, run: () => Promise<T> | T) => {
		try {
			return { ok: true as const, value: await run() };
		} catch (error) {
			const code =
				error instanceof Error && "code" in error
					? `: ${String(error.code)}`
					: "";
			return { ok: false as const, reason: `${reason}${code}` };
		}
	};
	const modules = join(root, "node_modules");
	const marker = await step("payload-key", () =>
		readFile(join(payload, ".hobo-ci-deps-key"), "utf8"),
	);
	if (!marker.ok) return miss(marker.reason);
	if (marker.value.trim() !== expected) return miss("payload-key-mismatch");
	const linked = await step(
		"modules-not-linked",
		async () =>
			(await realpath(modules)) ===
			(await realpath(join(payload, "node_modules"))),
	);
	if (!linked.ok) return miss(linked.reason);
	if (!linked.value) return miss("modules-not-linked");
	const store = await step(
		"virtual-store",
		async () =>
			PNPM_VIRTUAL_STORE.test(
				await readFile(join(modules, ".modules.yaml"), "utf8"),
			) && (await stat(join(modules, ".pnpm"))).isDirectory(),
	);
	if (!store.ok) return miss(store.reason);
	if (!store.value) return miss("virtual-store");
	const workspaceDirs = packageDirsByName(root);
	const actionsDir = workspaceDirs.get("@hobo/ci-gh-actions");
	const ciDir = workspaceDirs.get("@hobo/ci-core");
	if (actionsDir === undefined || ciDir === undefined)
		return miss("workspace-link");
	const workspaceLink = await step(
		"workspace-link",
		async () =>
			(await realpath(
				join(
					root,
					actionsDir,
					"node_modules",
					"@hobo",
					"ci-core",
					"package.json",
				),
			)) === join(root, ciDir, "package.json"),
	);
	if (!workspaceLink.ok) return miss(workspaceLink.reason);
	if (!workspaceLink.value) return miss("workspace-link");
	const loader = await step("loader-unresolved", () => {
		createRequire(join(root, "package.json")).resolve("oxc-transform");
		createRequire(join(root, actionsDir, "package.json")).resolve(
			"oxc-transform",
		);
	});
	if (!loader.ok) return miss(loader.reason);
	const executable = spawnSync("pnpm", ["exec", "turbo", "--version"], {
		cwd: root,
		env: process.env,
		stdio: "ignore",
		timeout: 30_000,
	});
	return executable.status === 0 ? { match: true } : miss("pnpm-exec");
}

if (command === "link") {
	try {
		await linkPayload();
	} catch (error) {
		console.error(
			`deps layer link failed: ${error instanceof Error ? error.message : "unknown"}`,
		);
	}
} else if (command === "check") {
	let expected = "unavailable";
	try {
		expected = await expectedKey();
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		console.error(`deps layer checkout-key unavailable: ${detail}`);
	}
	const result =
		expected === "unavailable" ? miss("checkout-key") : await matches(expected);
	const match = result.match;
	const actual = process.env.HOBO_CI_DEPS_LAYER ?? "none";
	console.log(
		`deps layer ${result.match ? "match" : `miss (${result.reason})`}: job=${actual}, checkout=${expected}\nmatch=${match}`,
	);
	if (process.env.GITHUB_OUTPUT)
		appendFileSync(process.env.GITHUB_OUTPUT, `match=${match}\n`);
	if (process.argv.includes("--require") && !match) process.exitCode = 1;
} else {
	throw new Error("usage: deps-layer.mts link|check [--require]");
}
