import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { slow } from "../../apps/cli/test/support/slow.js";
import {
	installSdkTarballsIntoApp,
	nodeModulesPathForPackageName,
	releaseOciDeployArgs,
	releasePnpmStore,
} from "../release/stage-release-oci-app.mts";
import { stageSdkArtifactsDir } from "../release/stage-sdk-artifacts.mts";

const root = join(import.meta.dirname, "..", "..");
const timeout = slow(600_000);

function runQuiet(cwd: string, command: string, args: readonly string[]): void {
	const result = spawnSync(command, args, { cwd, encoding: "utf8" });
	expect(
		result.status,
		`${result.stdout}\n${result.stderr}\n${result.error?.message ?? ""}`,
	).toBe(0);
}

describe("release OCI SDK deploy integration", () => {
	it(
		"overlays SDK tarballs into a pnpm-deploy app without npm install",
		() => {
			const previousSemver = process.env.HOBO_RELEASE_SEMVER;
			const previousNpmCache = process.env.npm_config_cache;
			const fixtureRoot = mkdtempSync(join(tmpdir(), "hobo-sdk-overlay-"));
			const appDir = join(fixtureRoot, "app");
			const artifactsDir = join(fixtureRoot, "artifacts");
			try {
				process.env.HOBO_RELEASE_SEMVER = "0.0.0-pr.test";
				process.env.npm_config_cache = join(fixtureRoot, "npm-cache");
				mkdirSync(appDir, { recursive: true });
				runQuiet(
					root,
					"pnpm",
					releaseOciDeployArgs("@hobo/cli", appDir, releasePnpmStore(root)),
				);
				stageSdkArtifactsDir(artifactsDir);
				installSdkTarballsIntoApp(appDir, artifactsDir);
				const cliPath = nodeModulesPathForPackageName(appDir, "@hobo-labs/cli");
				expect(readFileSync(join(cliPath, "package.json"), "utf8")).toMatch(
					/"name"\s*:\s*"@hobo-labs\/cli"/,
				);
				const probe = spawnSync(
					"node",
					[
						"--input-type=module",
						"-e",
						"Promise.all(['@hobo-labs/core', '@hobo-labs/platform-sdk/provisioning/alchemy/domain/identity', '@hobo-labs/platform-sdk/provisioning/alchemy/host/identity/sqlite', '@hobo/iac-alchemy/domain/identity'].map((specifier) => import(specifier))).then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); })",
					],
					{ cwd: appDir, encoding: "utf8" },
				);
				expect(probe.status, probe.stderr || probe.stdout).toBe(0);
			} finally {
				if (previousSemver === undefined)
					delete process.env.HOBO_RELEASE_SEMVER;
				else process.env.HOBO_RELEASE_SEMVER = previousSemver;
				if (previousNpmCache === undefined) delete process.env.npm_config_cache;
				else process.env.npm_config_cache = previousNpmCache;
				rmSync(fixtureRoot, { recursive: true, force: true });
			}
		},
		timeout,
	);
});
