import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Bundle from "alchemy/Bundle/Bundle";
import * as Effect from "effect/Effect";

export async function buildComposedPool(
	directory: string,
	input: string,
): Promise<string> {
	await symlink(
		fileURLToPath(new URL("../node_modules", import.meta.url)),
		join(directory, "node_modules"),
		process.platform === "win32" ? "junction" : "dir",
	);
	await Effect.runPromise(
		Bundle.build(
			{
				input,
				platform: "node",
				external: [
					"./compiled/probe.js",
					"rivetkit",
					/^rivetkit\//,
					/^@rivetkit\/(?!effect(\/|$))/,
				],
				resolve: { conditionNames: [...Bundle.NODE_CONDITION_NAMES] },
				plugins: [],
			},
			{
				dir: directory,
				format: "esm",
				entryFileNames: "node.mjs",
				codeSplitting: false,
			},
		),
	);
	return join(directory, "node.mjs");
}
