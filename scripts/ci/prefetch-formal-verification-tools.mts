import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const TLA_URL =
	"https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar";
const TLA_SHA256 =
	"936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

function baseDir(): string {
	const cached = process.env.HOBO_FORMAL_CACHE_DIR?.trim();
	if (cached) {
		mkdirSync(cached, { recursive: true, mode: 0o700 });
		return resolve(cached);
	}
	const fromEnv = process.env.RUNNER_TEMP ?? process.env.TMPDIR;
	const base = fromEnv ? resolve(fromEnv) : tmpdir();
	const dir = join(base, "hobo-formal-verification");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dir;
}

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function downloadJar(destination: string): void {
	if (existsSync(destination) && sha256File(destination) === TLA_SHA256) return;
	const result = spawnSync(
		"curl",
		[
			"-fsSL",
			"--retry",
			"3",
			"--retry-delay",
			"2",
			"--max-time",
			"120",
			"-o",
			destination,
			TLA_URL,
		],
		{ encoding: "utf8" },
	);
	if (result.status !== 0) {
		const detail = (result.stderr || result.stdout || "curl failed").trim();
		throw new Error(`Unable to download TLC 1.7.4: ${detail}`);
	}
	if (sha256File(destination) !== TLA_SHA256) {
		throw new Error("TLC jar checksum does not match the pinned release");
	}
}

function writeGithubEnv(key: string, value: string): void {
	const file = process.env.GITHUB_ENV;
	if (!file) return;
	appendFileSync(file, `${key}=${value}\n`, "utf8");
}

async function main(): Promise<void> {
	const base = baseDir();
	const jar = join(base, "tla2tools.jar");
	downloadJar(jar);
	writeGithubEnv("TLA2TOOLS", jar);
	process.stdout.write(`${jar}\n`);
}

main().catch((error) => {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
});
