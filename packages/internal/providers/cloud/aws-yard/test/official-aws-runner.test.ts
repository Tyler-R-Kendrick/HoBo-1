import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
	awsEmulatorRunArgs,
	motoEmulatorEnvironment,
	stageAwsEmulatorArgs,
} from "./aws-emulator-container.mts";

it("routes KMS and Batch to the started Moto instance, or skips both in official-only mode", () => {
	expect(motoEmulatorEnvironment("http://127.0.0.1:5000")).toEqual({
		HOBO_ALCHEMY_KMS_EMULATOR: "http://127.0.0.1:5000",
		HOBO_ALCHEMY_MOTO_ENDPOINT: "http://127.0.0.1:5000",
	});
	expect(motoEmulatorEnvironment(undefined)).toEqual({
		HOBO_ALCHEMY_KMS_EMULATOR: undefined,
		HOBO_ALCHEMY_MOTO_ENDPOINT: undefined,
	});
});

it("extracts the pinned archive in an isolated staging container and mounts its volume read-only", () => {
	const stage = stageAwsEmulatorArgs(
		"fixture",
		"base@sha256:abc",
		"pinned-digest",
		292_549_464,
	);
	expect(stage).toContain("none");
	expect(stage).toContain("/tmp:rw,noexec,nosuid,nodev,size=279m");
	expect(stage).toContain(
		"type=volume,source=fixture,target=/stage,volume-nocopy",
	);
	expect(stage.at(-1)).toBe("pinned-digest");
	const args = awsEmulatorRunArgs("fixture", "base@sha256:abc", {
		kind: "volume",
		name: "fixture",
	});
	expect(args).toContain(
		"type=volume,source=fixture,target=/verified,readonly,volume-nocopy",
	);
	expect(args).toContain("/verified/opt/aws-emulator/bin/aws-emulator");
	for (const flags of [args, stage]) {
		expect(flags).toContain("--read-only");
		expect(flags).toContain("--cap-drop");
		expect(flags).toContain("ALL");
		expect(flags).toContain("no-new-privileges");
	}
	expect(args).toContain("/root:rw,noexec,nosuid,size=128m");
	expect(args).toContain("/tmp:rw,noexec,nosuid,size=128m");
	expect(args).toContain("127.0.0.1::9297");
	const shared = awsEmulatorRunArgs("fixture", "base@sha256:abc", {
		kind: "mount",
		path: "/tmp/executable",
	});
	expect(shared).toContain(
		"type=bind,source=/tmp/executable,target=/usr/local/bin/aws-emulator,readonly",
	);
	expect(() =>
		awsEmulatorRunArgs("fixture", "base@sha256:abc", {
			kind: "mount",
			path: "/tmp/a,b",
		}),
	).toThrow("cannot contain a comma");
});

it.skipIf(process.platform !== "linux" || process.arch !== "x64")(
	"rejects an unverified emulator package before invoking Docker",
	() => {
		const directory = mkdtempSync(join(tmpdir(), "hobo-aws-runner-test-"));
		try {
			const archive = join(directory, "invalid.deb");
			const marker = join(directory, "docker-called");
			writeFileSync(archive, "not the pinned package");
			writeFileSync(
				join(directory, "docker"),
				'#!/bin/sh\n: > "$HOBO_TEST_DOCKER_MARKER"\nexit 98\n',
				{ mode: 0o700 },
			);
			const result = spawnSync(
				process.execPath,
				[
					"--experimental-strip-types",
					fileURLToPath(
						new URL("./run-official-aws-emulator.mts", import.meta.url),
					),
				],
				{
					encoding: "utf8",
					env: {
						...process.env,
						PATH: [directory, process.env.PATH ?? ""].join(delimiter),
						HOBO_AWS_EMULATOR_PACKAGE: archive,
						HOBO_TEST_DOCKER_MARKER: marker,
					},
					timeout: 30_000,
				},
			);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain("AWS emulator package digest mismatch");
			expect(existsSync(marker)).toBe(false);
			const cached = spawnSync(
				process.execPath,
				[
					fileURLToPath(
						new URL("./run-official-aws-emulator.mts", import.meta.url),
					),
				],
				{
					encoding: "utf8",
					env: {
						...process.env,
						PATH: [directory, process.env.PATH ?? ""].join(delimiter),
						HOBO_AWS_EMULATOR_PACKAGE: "",
						HOBO_AWS_EMULATOR_CACHE: archive,
						HOBO_TEST_DOCKER_MARKER: marker,
					},
					timeout: 30000,
				},
			);
			expect(cached.stderr).toContain("AWS emulator package digest mismatch");
			expect(existsSync(marker)).toBe(false);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

it("declares the component subprocess loader directly in AWS Yard", () => {
	const manifest = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf8"),
	);
	expect(manifest.devDependencies["@hobo/testing-contract-harness"]).toBe(
		"workspace:*",
	);
});
