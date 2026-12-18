import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type DockerInspectConfig,
	evaluateImageConfig,
	expectedConfig,
	loadReleaseOciManifest,
	releaseOciLabelVersion,
} from "../lib/release-oci-contract.mts";
import { releaseImageCandidateRef } from "./build-release-oci-image.mts";

const DOCKER_COMMAND_TIMEOUT_MS = 90_000;
export const LIVE_DOCKER_TEST_TIMEOUT_MS = DOCKER_COMMAND_TIMEOUT_MS + 30_000;

export function dockerInspectConfig(tag: string): DockerInspectConfig {
	const result = spawnSync(
		"docker",
		["inspect", "--format", "{{json .Config}}", tag],
		{ encoding: "utf8", timeout: DOCKER_COMMAND_TIMEOUT_MS },
	);
	if (result.status !== 0 || result.error) {
		throw new Error(
			[result.stderr, result.error?.message].filter(Boolean).join("\n") ||
				"docker inspect failed",
		);
	}
	const raw: unknown = JSON.parse(result.stdout);
	return raw as DockerInspectConfig;
}

export function dockerRunVersion(tag: string, probe: string[]) {
	const name = `hobo-release-probe-${process.pid}-${randomUUID()}`;
	const result = spawnSync(
		"docker",
		[
			"run",
			"--rm",
			"--init",
			"--sig-proxy=false",
			"--name",
			name,
			"--entrypoint",
			"",
			tag,
			...probe,
		],
		{
			encoding: "utf8",
			timeout: DOCKER_COMMAND_TIMEOUT_MS,
			killSignal: "SIGKILL",
		},
	);
	if (result.error)
		spawnSync("docker", ["rm", "--force", name], {
			encoding: "utf8",
			timeout: DOCKER_COMMAND_TIMEOUT_MS,
			killSignal: "SIGKILL",
		});
	return {
		ok: result.status === 0 && !result.error,
		out: `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? `\n${result.error.message}` : ""}`,
	} as const;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [imageId] = process.argv.slice(2);
	const manifest = loadReleaseOciManifest(
		join(import.meta.dirname, "..", ".."),
	);
	const image = manifest.images.find((entry) => entry.id === imageId);
	if (!image) throw new Error(`unknown release image id: ${imageId}`);
	const revision = process.env.HOBO_RELEASE_REVISION;
	if (!revision) throw new Error("HOBO_RELEASE_REVISION is required");
	const tag = releaseImageCandidateRef(image.id);
	const expected = expectedConfig(
		manifest,
		image,
		revision,
		releaseOciLabelVersion(),
	);
	const failed = evaluateImageConfig(expected, dockerInspectConfig(tag)).filter(
		(check) => !check.ok,
	);
	if (failed.length > 0)
		throw new Error(failed.map((check) => check.detail).join("\n"));
	if (image.versionProbe?.length) {
		const result = dockerRunVersion(tag, image.versionProbe);
		if (!result.ok)
			throw new Error(result.out || `${tag} version probe failed`);
	}
	console.log(`verified ${tag}`);
}
