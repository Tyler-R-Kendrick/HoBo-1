import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Bundle from "alchemy/Bundle/Bundle";
import * as Effect from "effect/Effect";
export function digestPoolSources(paths: readonly string[]) {
	const hash = createHash("sha256");
	for (const path of paths) {
		const bytes = readFileSync(path);
		hash.update(`${bytes.length}:`);
		hash.update(bytes);
	}
	return `sha256:${hash.digest("hex")}`;
}
export function capturePoolHost() {
	let main: string | undefined;
	return {
		get main() {
			return main;
		},
		host: {
			deployExternal: ({ main: selected }: { main: string }) =>
				Effect.sync(() => {
					main = selected;
				}),
			deployDockerfile: () => Effect.void,
			deployCrate: () => Effect.void,
		},
	};
}
export async function preparePoolBundle() {
	const bundleDirectory = join(process.cwd(), "pool");
	await mkdir(bundleDirectory);
	await symlink(
		fileURLToPath(new URL("../../node_modules", import.meta.url)),
		join(bundleDirectory, "node_modules"),
		process.platform === "win32" ? "junction" : "dir",
	);
	const bundle = (input: string, entryFileNames: string) =>
		Effect.runPromise(
			Bundle.build(
				{
					input,
					platform: "node",
					external: ["rivetkit", /^rivetkit\//, /^@rivetkit\/(?!effect(\/|$))/],
					resolve: { conditionNames: [...Bundle.NODE_CONDITION_NAMES] },
					plugins: [],
				},
				{
					dir: bundleDirectory,
					format: "esm",
					entryFileNames,
					codeSplitting: false,
				},
			),
		);

	function launch(env: NodeJS.ProcessEnv, marker: string, label: string) {
		const child = spawn(process.execPath, [join(bundleDirectory, "node.mjs")], {
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const done = once(child, "exit");
		let log = "";
		const ready = new Promise<void>((resolve) => {
			for (const output of [child.stdout, child.stderr])
				output.on("data", (chunk) => {
					log = (log + chunk).slice(-12000);
					if (log.includes(marker)) resolve();
				});
		});
		async function waitForReady() {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					ready,
					done.then(() => {
						throw new Error(`Rivet ${label} pool exited before readiness`);
					}),
					new Promise<never>((_, reject) => {
						timer = setTimeout(
							() => reject(new Error(`Rivet ${label} pool startup timed out`)),
							30_000,
						);
					}),
				]);
			} finally {
				clearTimeout(timer);
			}
		}
		return {
			child,
			done,
			get log() {
				return log;
			},
			waitForReady,
		};
	}
	return { bundleDirectory, bundle, launch };
}
