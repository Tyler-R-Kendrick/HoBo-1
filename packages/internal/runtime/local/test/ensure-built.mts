import { spawnSync } from "node:child_process";

if (!process.env.TURBO_HASH) {
	const result = spawnSync(
		"pnpm",
		[
			"exec",
			"turbo",
			"run",
			"build",
			"--filter=@hobo/runtime-local",
			"--filter=@hobo/data-node-sqlite",
			"--concurrency=2",
		],
		{ stdio: "inherit", shell: false },
	);
	process.exit(result.status ?? 1);
}
