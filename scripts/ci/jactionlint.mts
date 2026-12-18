import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const JACTIONLINT_VERSION = "2.7.2";
export const JACTIONLINT_ARGS: readonly string[] = [
	"--oneline",
	"--no-online",
	"--shellcheck=",
	"--pyflakes=",
];
const DOWNLOAD_TIMEOUT_MS = 120_000;

export type JactionlintArchive = Readonly<{ name: string; sha256: string }>;
export type JactionlintArchives = Readonly<Record<string, JactionlintArchive>>;

export const JACTIONLINT_ARCHIVES = {
	"linux-x64": {
		name: `jactionlint_${JACTIONLINT_VERSION}_linux_amd64.tar.gz`,
		sha256: "6b5a37621126f35ff232f1f05fe1967e737e54365f1e76dd57a6016df1dd55fa",
	},
	"linux-arm64": {
		name: `jactionlint_${JACTIONLINT_VERSION}_linux_arm64.tar.gz`,
		sha256: "f12a21e1cee09c399eb74be4f949c046efe8a4662af872e2ef95e432611eaf0f",
	},
	"darwin-x64": {
		name: `jactionlint_${JACTIONLINT_VERSION}_darwin_amd64.tar.gz`,
		sha256: "2e9052986882cdb738c82835ad55ae1f960099efc8c455d8bb659e6a53565742",
	},
	"darwin-arm64": {
		name: `jactionlint_${JACTIONLINT_VERSION}_darwin_arm64.tar.gz`,
		sha256: "f7bc3de68558806d455a986b453a5c8a00181320199aff81e1888b2baddb6f08",
	},
} as const satisfies JactionlintArchives;

export type FetchBytes = (url: string) => Promise<Uint8Array>;

export type EnsureJactionlint = Readonly<{
	target: string;
	cacheRoot: string;
	fetchBytes: FetchBytes;
	archives?: JactionlintArchives;
	releaseUrl?: string;
}>;

export function jactionlintCacheRoot(
	env: NodeJS.ProcessEnv = process.env,
): string {
	const xdg = env.XDG_CACHE_HOME;
	const base =
		xdg !== undefined && isAbsolute(xdg)
			? xdg
			: join(env.HOME ?? homedir(), ".cache");
	return join(base, "hobo-jactionlint");
}

export function jactionlintArchiveFor(
	target: string,
	archives: JactionlintArchives = JACTIONLINT_ARCHIVES,
): JactionlintArchive {
	const archive = Object.hasOwn(archives, target)
		? archives[target]
		: undefined;
	if (archive === undefined) {
		const supported = Object.keys(archives).sort().join(", ");
		throw new Error(
			`jactionlint ${JACTIONLINT_VERSION} is not pinned for ${target}; supported: ${supported}`,
		);
	}
	return archive;
}

export function sha256Of(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export async function ensureJactionlint({
	target,
	cacheRoot,
	fetchBytes,
	archives = JACTIONLINT_ARCHIVES,
	releaseUrl = `https://github.com/jdx/jactionlint/releases/download/v${JACTIONLINT_VERSION}`,
}: EnsureJactionlint): Promise<string> {
	const archive = jactionlintArchiveFor(target, archives);
	const home = join(cacheRoot, archive.sha256);
	const binary = join(home, "jactionlint");
	if (existsSync(binary)) return binary;

	const bytes = await fetchBytes(`${releaseUrl}/${archive.name}`);
	const actual = sha256Of(bytes);
	if (actual !== archive.sha256) {
		throw new Error(
			`${archive.name} has sha256 ${actual}, but the pin is ${archive.sha256}`,
		);
	}

	mkdirSync(cacheRoot, { recursive: true });
	const staging = mkdtempSync(join(cacheRoot, ".staging-"));
	try {
		const tarball = join(staging, archive.name);
		writeFileSync(tarball, bytes);
		const unpacked = spawnSync(
			"tar",
			["-xzf", tarball, "-C", staging, "jactionlint"],
			{ encoding: "utf8" },
		);
		if (unpacked.status !== 0) {
			throw new Error(
				`could not unpack jactionlint from ${archive.name}: ${unpacked.stderr.trim()}`,
			);
		}
		chmodSync(join(staging, "jactionlint"), 0o755);
		rmSync(tarball);
		if (!existsSync(binary)) renameSync(staging, home);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
	return binary;
}

async function downloadBytes(url: string): Promise<Uint8Array> {
	const response = await fetch(url, {
		signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
	});
	if (!response.ok) {
		throw new Error(`GET ${url} answered ${response.status}`);
	}
	return new Uint8Array(await response.arrayBuffer());
}

async function main(): Promise<void> {
	const binary = await ensureJactionlint({
		target: `${process.platform}-${process.arch}`,
		cacheRoot: jactionlintCacheRoot(),
		fetchBytes: downloadBytes,
	});
	const run = spawnSync(
		binary,
		[...JACTIONLINT_ARGS, ...process.argv.slice(2)],
		{
			stdio: "inherit",
		},
	);
	if (run.error !== undefined) throw run.error;
	process.exit(run.status ?? 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	main().catch((error: Error) => {
		console.error(`jactionlint: ${error.message}`);
		process.exit(1);
	});
}
