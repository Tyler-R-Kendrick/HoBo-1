#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
);
const require = createRequire(path.join(root, "package.json"));

const verb = process.argv[2] ?? "";
const passthrough = process.argv.slice(3).filter((a) => a !== "--" && a !== "");

function failInstall(reason: string): never {
	console.error(`fail  ${reason}`);
	console.error(
		"next  bash scripts/dev/bootstrap.sh --project-only && pnpm run install:check",
	);
	console.error(
		"hint  Workspace scripts need local deps (oxc-transform). Install once, then re-run.",
	);
	process.exit(1);
}

function hasNodeModules(): boolean {
	return existsSync(path.join(root, "node_modules"));
}

function resolvesTypeScriptLoader(): boolean {
	try {
		require.resolve("oxc-transform");
		return true;
	} catch {
		return false;
	}
}

function runNode(loaderArgs: string[], script: string, args: string[]): number {
	const result = spawnSync(process.execPath, [...loaderArgs, script, ...args], {
		cwd: root,
		stdio: "inherit",
		env: process.env,
	});
	if (result.error) {
		console.error(`fail  could not spawn node: ${result.error.message}`);
		return 1;
	}
	return result.status ?? 1;
}

if (verb === "doctor") {
	const code = runNode(
		["--experimental-strip-types"],
		path.join(root, "scripts/dev/doctor.ts"),
		passthrough,
	);
	process.exit(code);
}

if (verb === "agent:check" || verb === "check") {
	if (!hasNodeModules()) {
		failInstall("node_modules missing — cannot run agent:check");
	}
	if (!resolvesTypeScriptLoader()) {
		failInstall("package 'oxc-transform' not found under node_modules");
	}
	const code = runNode(
		[],
		path.join(root, "scripts/dev/run-relevant-checks.ts"),
		passthrough,
	);
	process.exit(code);
}

console.error("usage: dx-preflight.mts <doctor|agent:check> [-- script-args…]");
process.exit(2);
