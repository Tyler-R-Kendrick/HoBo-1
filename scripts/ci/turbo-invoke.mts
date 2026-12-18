import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { accessSync, constants, globSync } from "node:fs";
import { join } from "node:path";

export function turboCacheEmpty(env: NodeJS.ProcessEnv = process.env): boolean {
	return (
		!(env.TURBO_CACHE ?? "")
			.split(",")
			.some((item) => item.trim().startsWith("remote:")) &&
		globSync("*.tar.zst", { cwd: env.TURBO_CACHE_DIR || ".turbo/cache" })
			.length === 0
	);
}

export type TurboInvoke = Readonly<{
	command: string;
	prefix: readonly string[];
}>;

export function resolveTurboInvoke(
	env: NodeJS.ProcessEnv = process.env,
	root = process.cwd(),
): TurboInvoke {
	const mode = env.HOBO_TURBO_INVOKER?.trim();
	if (mode === "mise") {
		return { command: "mise", prefix: ["exec", "--", "turbo"] };
	}
	const fallback = { command: "pnpm", prefix: ["exec", "turbo"] };
	if (mode || process.platform === "win32") return fallback;
	const command = join(root, "node_modules", ".bin", "turbo");
	try {
		accessSync(command, constants.X_OK);
	} catch {
		return fallback;
	}
	return { command, prefix: [] };
}

export function workspaceTurbo(
	args: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
	root = process.cwd(),
): TurboInvoke {
	if (args[0] !== "exec" || args[1] !== "turbo")
		return { command: "pnpm", prefix: args };
	const { command, prefix } = resolveTurboInvoke(env, root);
	return { command, prefix: [...prefix, ...args.slice(2)] };
}

export function spawnTurbo(
	args: readonly string[],
	env: NodeJS.ProcessEnv,
): SpawnSyncReturns<string> {
	const { command, prefix } = resolveTurboInvoke(env);
	return spawnSync(command, [...prefix, ...args], {
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
		env,
	});
}
