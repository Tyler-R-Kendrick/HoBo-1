import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	type DockerInspectConfig,
	evaluateImageConfig,
	expectedConfig,
	loadReleaseOciManifest,
	releaseOciLabelVersion,
} from "../lib/release-oci-contract.mts";
import { releaseImageCandidateRef } from "../release/build-release-oci-image.mts";
import {
	assertNpmScopeMapAllowlist,
	loadNpmScopeMap,
	mapPackageName,
} from "../release/npm-publish-scope.mts";

const root = join(import.meta.dirname, "..", "..");

describe("release npm scope map", () => {
	it("maps @hobo/core to @hobo-labs/core", () => {
		const map = loadNpmScopeMap();
		expect(map.publicScope).toBe("@hobo-labs");
		expect(mapPackageName("@hobo/core", map)).toBe("@hobo-labs/core");
	});

	it("rejects invalid scope map shapes at load boundary", () => {
		expect(() =>
			assertNpmScopeMapAllowlist({
				publicScope: "@hobo-labs",
				packages: { bad: "@hobo-labs/x" },
			}),
		).toThrow(/invalid workspace key/);
	});

	it("lists every mapped package under deploy/release/", () => {
		expect(existsSync(join(root, "deploy/release/npm-scope-map.json"))).toBe(
			true,
		);
	});
});

describe("release OCI image contract (manifest)", () => {
	const manifest = loadReleaseOciManifest(root);

	it("declares GHCR repository prefix under hobo-labs", () => {
		expect(manifest.repositoryPrefix).toBe("ghcr.io/hobo-labs/hobo");
		expect(manifest.images.length).toBeGreaterThanOrEqual(5);
	});

	it("OCI version label uses releaseSemverFromEnv (not raw HOBO_RELEASE_VERSION)", () => {
		expect(releaseOciLabelVersion({ HOBO_RELEASE_VERSION: "pr-1720" })).toBe(
			"0.0.0-pr.1720",
		);
	});

	for (const image of manifest.images) {
		it(`${image.id} declares dockerfile and non-root user`, () => {
			expect(existsSync(join(root, image.dockerfile))).toBe(true);
			expect(image.user).toMatch(/^1000:1000$/);
			expect(image.entrypoint.length).toBeGreaterThan(0);
		});

		it(`${image.id} has a runtime-only Dockerfile`, () => {
			const dockerfile = readFileSync(join(root, image.dockerfile), "utf8");
			expect(dockerfile).not.toMatch(/pnpm\s+install|turbo\s+run|AS build/);
			expect(dockerfile).not.toMatch(
				/chown\s+-R\s+.*\/(home\/hobo|work|sdk)\b/,
			);
		});

		it(`${image.id} declares contract volumes in the Dockerfile`, () => {
			const dockerfile = readFileSync(join(root, image.dockerfile), "utf8");
			const volumeMatch = dockerfile.match(/^\s*VOLUME\s+\[(.*)\]/m);
			const volumeList = volumeMatch?.[1];
			const declared = volumeList
				? volumeList
						.split(",")
						.map((part) => part.trim().replace(/^["']|["']$/g, ""))
				: [];
			expect([...declared].sort()).toEqual([...(image.volumes ?? [])].sort());
		});
	}

	it("server images declare health checks and ports", () => {
		const servers = manifest.images.filter((i) => i.expose?.length);
		for (const image of servers) {
			expect(image.healthcheckPath, image.id).toBeTruthy();
			expect(image.healthcheckPort, image.id).toBeTruthy();
		}
	});
});

const DOCKER_COMMAND_TIMEOUT_MS = 90_000;
const LIVE_DOCKER_TEST_TIMEOUT_MS = DOCKER_COMMAND_TIMEOUT_MS + 30_000;

function dockerInspectConfig(tag: string): DockerInspectConfig {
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

function dockerRunVersion(tag: string, probe: string[]) {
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

describe("release OCI image contract (live docker)", () => {
	const live = process.env.HOBO_RELEASE_OCI_CONTRACT === "live";
	const manifest = loadReleaseOciManifest(root);
	const requestedIds = process.env.HOBO_RELEASE_OCI_IMAGE_ID?.split(",")
		.map((id) => id.trim())
		.filter((id) => id.length > 0);
	const liveIds = requestedIds?.length
		? requestedIds
		: manifest.images.map((image) => image.id);
	const revision = process.env.HOBO_RELEASE_REVISION ?? "deadbeef";

	function liveLabelVersion(): string {
		return releaseOciLabelVersion({
			HOBO_RELEASE_SEMVER: process.env.HOBO_RELEASE_SEMVER,
			HOBO_RELEASE_VERSION: process.env.HOBO_RELEASE_VERSION,
		});
	}

	for (const image of manifest.images) {
		const selected = live && liveIds.includes(image.id);
		it.runIf(selected)(
			`${image.id} evaluates built image config`,
			() => {
				const expected = expectedConfig(
					manifest,
					image,
					revision,
					liveLabelVersion(),
				);
				const config = dockerInspectConfig(releaseImageCandidateRef(image.id));
				const checks = evaluateImageConfig(expected, config);
				const failed = checks.filter((check) => !check.ok);
				expect(
					failed,
					failed.map((failure) => failure.detail).join("; "),
				).toEqual([]);
			},
			LIVE_DOCKER_TEST_TIMEOUT_MS,
		);

		it.runIf(selected)(
			`${image.id} runs its version probe as non-root`,
			() => {
				if (!image.versionProbe?.length) return;
				const run = dockerRunVersion(
					releaseImageCandidateRef(image.id),
					image.versionProbe,
				);
				expect(run.ok, run.out).toBe(true);
			},
			LIVE_DOCKER_TEST_TIMEOUT_MS,
		);
	}
});
