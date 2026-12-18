import { spawnSync } from "node:child_process";

export function ensureFormalBuild(
	packageName: string,
	cwd = process.cwd(),
): void {
	const built = process.env.HOBO_FORMAL_BUILT_PACKAGES?.split(" ") ?? [];
	if (built.includes(packageName)) return;
	const result = spawnSync(
		"pnpm",
		[
			"exec",
			"turbo",
			"run",
			"build",
			`--filter=${packageName}`,
			"--concurrency=2",
		],
		{ cwd, stdio: "inherit" },
	);
	if (result.error) throw result.error;
	if (result.status !== 0) process.exit(result.status ?? 1);
}
