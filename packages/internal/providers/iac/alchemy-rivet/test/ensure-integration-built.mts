import { spawnSync } from "node:child_process";

if (!process.env.TURBO_HASH) {
	const result = spawnSync(
		"pnpm",
		[
			"exec",
			"turbo",
			"run",
			"build",
			"--filter=@hobo/economics-broker",
			"--filter=@hobo/economics-dispatcher",
			"--filter=@hobo/economics-pricing",
			"--filter=@hobo/bindles",
		],
		{ stdio: "inherit", shell: false },
	);
	process.exit(result.status ?? 1);
}
