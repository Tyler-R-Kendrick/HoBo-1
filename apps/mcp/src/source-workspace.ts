import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type WorkspaceBuild = (
	root: string,
	args: readonly string[],
	signal: AbortSignal,
	command?: string,
) => Promise<number>;

export const SOURCE_WORKSPACE_INSTALL_ARGS = Object.freeze([
	"install",
	"--frozen-lockfile",
	"--prefer-offline",
]);

export const SOURCE_WORKSPACE_BUILD_ARGS = Object.freeze([
	"run",
	"build",
	"--filter=@hobo/cli^...",
	"--output-logs=errors-only",
]);

function turboAt(root: string): string {
	return path.join(root, "node_modules", ".bin", "turbo");
}

export function sourceWorkspaceRoot(entryUrl: string): string | undefined {
	const entry = fileURLToPath(entryUrl);
	if (path.extname(entry) !== ".ts") return undefined;
	const root = path.resolve(path.dirname(entry), "..", "..", "..", "..");
	return existsSync(path.join(root, "turbo.json")) && existsSync(turboAt(root))
		? root
		: undefined;
}

export function workspaceInstalled(root: string): boolean {
	try {
		return (
			readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8") ===
			readFileSync(
				path.join(root, "node_modules", ".pnpm", "lock.yaml"),
				"utf8",
			)
		);
	} catch {
		return false;
	}
}

export const turboBuild: WorkspaceBuild = (
	root,
	args,
	signal,
	command = turboAt(root),
) =>
	new Promise((resolve) => {
		const child = spawn(command, [...args], {
			cwd: root,
			env: { ...process.env, TURBO_TELEMETRY_DISABLED: "1" },
			stdio: ["ignore", process.stderr, process.stderr],
			signal,
		});
		const stop = () => child.kill();
		process.once("exit", stop);
		const settle = (code: number) => {
			process.off("exit", stop);
			resolve(code);
		};
		child.once("error", () => settle(1));
		child.once("exit", (code) => settle(code ?? 1));
	});

export async function prepareSourceWorkspace(
	entryUrl: string,
	signal: AbortSignal,
	build: WorkspaceBuild = turboBuild,
	installed: (root: string) => boolean = workspaceInstalled,
): Promise<void> {
	const root = sourceWorkspaceRoot(entryUrl);
	if (root === undefined) return;
	if (!installed(root)) {
		const code = await build(
			root,
			SOURCE_WORKSPACE_INSTALL_ARGS,
			signal,
			"pnpm",
		);
		if (signal.aborted)
			throw new Error(
				"the host closed the connection while the workspace was installing",
			);
		if (code !== 0)
			throw new Error(
				`installing the workspace's locked dependencies failed (pnpm exit ${code}); run pnpm ${SOURCE_WORKSPACE_INSTALL_ARGS.join(" ")} in ${root}`,
			);
	}
	const code = await build(root, SOURCE_WORKSPACE_BUILD_ARGS, signal);
	if (signal.aborted)
		throw new Error(
			"the host closed the connection while the workspace was building",
		);
	if (code !== 0)
		throw new Error(
			`building the workspace packages @hobo/cli imports failed (turbo exit ${code}); run pnpm install, then pnpm exec turbo ${SOURCE_WORKSPACE_BUILD_ARGS.join(" ")} in ${root}`,
		);
}
