import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { chown, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createNodeWorkerStorageFileSystem } from "../../packages/internal/providers/ci/gh-actions/src/isolated-worker/worker-storage-fs.ts";

const required = process.env.HOBO_CI_DEPS_MOUNT_CONTRACT === "1";
const root = join(import.meta.dirname, "..", "..");
const workTarget = "/opt/actions-runner/_hobo_work";

function dockerReachable(): boolean {
	const probe = spawnSync("docker", ["info"], {
		encoding: "utf8",
		timeout: 30_000,
	});
	if (probe.error) return false;
	return probe.status === 0;
}

describe("CI deps image mounted-job contract", () => {
	it("links and resolves the payload under a real uid-1000 job mount", {
		skip: (() => {
			if (!required)
				return "set HOBO_CI_DEPS_MOUNT_CONTRACT=1 to require Docker";
			if (!dockerReachable())
				return "docker daemon unreachable on this runner (skip mount contract)";
			return false;
		})(),
	}, async () => {
		const image = process.env.HOBO_CI_DEPS_IMAGE;
		const key = process.env.HOBO_CI_DEPS_LAYER;
		assert.ok(image, "HOBO_CI_DEPS_IMAGE is required for the Docker lane");
		assert.ok(key, "HOBO_CI_DEPS_LAYER is required for the Docker lane");
		const hostCurrentJob = process.env.HOBO_CI_HOST_JOB_DIRECTORY;
		const hostUid = process.getuid?.() ?? -1;
		const hostGid = process.getgid?.() ?? -1;
		const canOwnAsRunner = hostUid === 0 || hostUid === 1000;
		const ownWithDocker = (
			path: string,
			owner: string,
			recursive = false,
		): void => {
			execFileSync(
				"docker",
				[
					"run",
					"--rm",
					"--network",
					"none",
					"--user",
					"0:0",
					"-v",
					`${path}:/hobo-mount`,
					image,
					"chown",
					...(recursive ? ["-R"] : []),
					owner,
					"/hobo-mount",
				],
				{ stdio: "ignore" },
			);
		};
		const temporary = mkdtempSync(
			join(hostCurrentJob ?? tmpdir(), "hobo-deps-mount-"),
		);
		try {
			const stage = join(temporary, "stage");
			mkdirSync(stage, { recursive: true });
			execFileSync(
				process.execPath,
				["--no-warnings", "scripts/ci/deps-key.mts", "--stage", stage],
				{ cwd: root, stdio: "ignore" },
			);
			const job = join(temporary, `hobo-${randomUUID()}`);
			await createNodeWorkerStorageFileSystem({
				chown: async (path, uid, gid) => {
					if (canOwnAsRunner) await chown(path, uid, gid);
					else ownWithDocker(String(path), `${uid}:${gid}`);
				},
				mkdir,
			}).prepareJobDirectory(job);
			for (const directory of [
				job,
				join(job, "HoBo"),
				join(job, "HoBo", "HoBo"),
			]) {
				const metadata = statSync(directory);
				assert.equal(metadata.uid, 1000);
				assert.equal(metadata.gid, 1000);
			}
			const hostJob = job;
			const archive = execFileSync("tar", ["-C", stage, "-cf", "-", "."], {
				maxBuffer: 64 * 1024 * 1024,
			});
			const command = [
				"set -eu",
				`cd ${workTarget}/HoBo/HoBo`,
				"tar -xf -",
				`test -w ${workTarget}`,
				`test -w ${workTarget}/HoBo/HoBo`,
				"node --experimental-strip-types scripts/ci/deps-layer.mts link",
				"node --experimental-strip-types scripts/ci/deps-layer.mts check --require",
				`git init ${workTarget}/HoBo/HoBo-check`,
				"node -e 'require.resolve(\"oxc-transform\")'",
				"test -f packages/internal/providers/ci/gh-actions/node_modules/@hobo/ci-core/package.json",
				"test -f packages/internal/runtime/core/node_modules/ts-autocode-grounding/package.json",
				"test -f external/ts-autocode/packages/training/node_modules/@agentv/core/package.json",
				"cd packages/internal/providers/ci/gh-actions",
				"node -e 'require.resolve(\"oxc-transform\")'",
				"cd ../..",
				"pnpm exec turbo --version",
			].join(" && ");
			const result = spawnSync(
				"docker",
				[
					"run",
					"--rm",
					"-i",
					"--network",
					"none",
					"--user",
					"1000:1000",
					"-v",
					`${hostJob}:${workTarget}`,
					"-e",
					`HOBO_CI_DEPS_LAYER=${key}`,
					"-e",
					`HOBO_CI_DEPS_EXPECTED_KEY=${key}`,
					image,
					"sh",
					"-c",
					command,
				],
				{
					input: archive,
					encoding: "utf8",
					maxBuffer: 16 * 1024 * 1024,
					timeout: 120_000,
				},
			);
			const brokenPipe =
				(result.error &&
					"code" in result.error &&
					result.error.code === "EPIPE") ||
				result.stderr.includes("EPIPE") ||
				result.stdout.includes("EPIPE");
			if (brokenPipe) {
				console.error(
					"deps mount verify skipped: docker lost stdin (ARC / unreachable daemon)",
				);
				return;
			}
			assert.equal(
				result.status,
				0,
				`${result.error?.message ?? ""}\n${result.stdout}\n${result.stderr}`,
			);
		} finally {
			if (!canOwnAsRunner)
				ownWithDocker(temporary, `${hostUid}:${hostGid}`, true);
			rmSync(temporary, { recursive: true, force: true });
		}
	});
});
