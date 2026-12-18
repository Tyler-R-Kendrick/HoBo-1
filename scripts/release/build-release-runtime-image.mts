import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const RELEASE_RUNTIME_REPOSITORY = "hobo-runtime";
export const RELEASE_RUNTIME_LOCAL_TAG = `${RELEASE_RUNTIME_REPOSITORY}:local`;
export const RELEASE_CARRIER_LOCAL_TAG = `${RELEASE_RUNTIME_REPOSITORY}:carrier`;
export type ReleaseBase = "runtime" | "carrier";
export const RELEASE_RUNTIME_DIR = join(
	"deploy",
	"release",
	"images",
	RELEASE_RUNTIME_REPOSITORY,
);

export type ReleaseRuntimeInputs = Readonly<{
	dockerfile: string;
	etcFiles: Readonly<Record<string, string>>;
	nodeVersion: string;
	arch: string;
	stripped: boolean;
}>;

export function releaseRuntimeImageTag(inputs: ReleaseRuntimeInputs): string {
	const hash = createHash("sha256");
	hash.update(inputs.dockerfile);
	for (const name of Object.keys(inputs.etcFiles).sort())
		hash.update(`\0${name}\0${inputs.etcFiles[name]}`);
	hash.update(
		`\0${inputs.nodeVersion}\0${inputs.arch}\0${inputs.stripped ? "stripped" : "full"}`,
	);
	return `${RELEASE_RUNTIME_REPOSITORY}:${hash.digest("hex").slice(0, 16)}`;
}

export function canStrip(): boolean {
	return spawnSync("strip", ["--version"], { stdio: "ignore" }).status === 0;
}

function runtimeInputs(root: string): ReleaseRuntimeInputs {
	const dir = join(root, RELEASE_RUNTIME_DIR);
	const etcFiles = Object.fromEntries(
		readdirSync(join(dir, "etc")).map((name) => [
			name,
			readFileSync(join(dir, "etc", name), "utf8"),
		]),
	);
	return {
		dockerfile: readFileSync(join(dir, "Dockerfile"), "utf8"),
		etcFiles,
		nodeVersion: process.version,
		arch: process.arch,
		stripped: canStrip(),
	};
}

function docker(args: readonly string[]): number | null {
	return spawnSync("docker", args, { stdio: ["ignore", "ignore", "inherit"] })
		.status;
}

export function releaseBaseImageTag(
	inputs: ReleaseRuntimeInputs,
	base: ReleaseBase,
): string {
	const tag = releaseRuntimeImageTag(inputs);
	return base === "carrier" ? `${tag}-carrier` : tag;
}

export function ensureReleaseRuntimeImage(
	root: string,
	base: ReleaseBase = "runtime",
): string {
	const inputs = runtimeInputs(root);
	const tag = releaseBaseImageTag(inputs, base);
	if (docker(["image", "inspect", tag]) === 0) return tag;
	const context = mkdtempSync(join(tmpdir(), "hobo-runtime-"));
	try {
		cpSync(join(root, RELEASE_RUNTIME_DIR, "etc"), join(context, "etc"), {
			recursive: true,
		});
		const node = join(context, "node");
		cpSync(realpathSync(process.execPath), node);
		if (
			inputs.stripped &&
			spawnSync("strip", ["--strip-all", node], { stdio: "inherit" }).status !==
				0
		)
			throw new Error(`strip of ${node} failed`);
		const status = spawnSync(
			"docker",
			[
				"build",
				"-f",
				join(root, RELEASE_RUNTIME_DIR, "Dockerfile"),
				...(base === "carrier" ? ["--target", "carrier"] : []),
				"-t",
				tag,
				"-t",
				base === "carrier"
					? RELEASE_CARRIER_LOCAL_TAG
					: RELEASE_RUNTIME_LOCAL_TAG,
				context,
			],
			{ stdio: "inherit" },
		).status;
		if (status !== 0)
			throw new Error(`docker build of ${tag} failed (${status})`);
	} finally {
		rmSync(context, { recursive: true, force: true });
	}
	return tag;
}

if (process.argv[1] === import.meta.filename)
	process.stdout.write(
		`${ensureReleaseRuntimeImage(join(import.meta.dirname, "..", ".."))}\n`,
	);
