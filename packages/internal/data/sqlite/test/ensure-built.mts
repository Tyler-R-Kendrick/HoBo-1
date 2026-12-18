import { spawnSync } from "node:child_process";

if (!process.env.TURBO_HASH) {
	const result = spawnSync(
		"pnpm",
		[
			"exec",
			"turbo",
			"run",
			"build",
			"--filter=@hobo/data-sqlite",
			"--filter=@hobo/data-node-sqlite",
			"--concurrency=100%",
		],
		{ stdio: "inherit", shell: false },
	);
	process.exit(result.status ?? 1);
}
