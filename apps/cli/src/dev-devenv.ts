import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { join } from "node:path";

export async function launchDevInDevenv(
	projectDir: string,
	profile: string | undefined,
	args: readonly string[],
): Promise<number> {
	const config = await stat(join(projectDir, "devenv.nix")).catch(
		() => undefined,
	);
	if (!config?.isFile()) {
		process.stderr.write(
			`hobo dev: no devenv.nix in ${projectDir}. Use --no-devenv to run without devenv.\n`,
		);
		return 1;
	}
	const main = process.argv[1];
	if (main === undefined) return 1;
	const separator = args.indexOf("--");
	const flagEnd = separator === -1 ? args.length : separator;
	const nodeArgs = [
		...process.execArgv,
		main,
		...args.slice(0, flagEnd),
		"--no-devenv",
		"--cwd",
		projectDir,
		...args.slice(flagEnd),
	];
	const shellArgs = [
		...(profile === undefined ? [] : ["--profile", profile]),
		"shell",
		"--",
		process.execPath,
		...nodeArgs,
	];
	return new Promise((resolve) => {
		const child = spawn("devenv", shellArgs, {
			cwd: projectDir,
			stdio: "inherit",
		});
		let interrupted: number | undefined;
		let failedToStart = false;
		const interrupt = () => {
			interrupted = 130;
			child.kill("SIGINT");
		};
		const terminate = () => {
			interrupted = 143;
			child.kill("SIGTERM");
		};
		process.on("SIGINT", interrupt);
		process.on("SIGTERM", terminate);
		child.once("error", (error) => {
			failedToStart = true;
			const reason =
				"code" in error && error.code === "ENOENT"
					? "devenv was not found on PATH. Use --no-devenv to run without devenv."
					: error.message;
			process.stderr.write(`hobo dev: ${reason}\n`);
		});
		child.once("close", (code, signal) => {
			process.removeListener("SIGINT", interrupt);
			process.removeListener("SIGTERM", terminate);
			if (failedToStart && interrupted === undefined) {
				resolve(1);
				return;
			}
			resolve(
				interrupted ??
					code ??
					(signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1),
			);
		});
	});
}
