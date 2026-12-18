import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

const action = readFileSync(
	new URL("../../.github/actions/pnpm-store/action.yml", import.meta.url),
	"utf8",
);

const cacheOutputs = [
	"use-cache=true",
	"path=/home/runner/.local/share/pnpm/store/v10",
	"lockfile-hash=f333c3d4e0a986d773420972c48d9973ba376d8f877f5252aeb4ba5ec827af4b",
];

function resolveStore(
	env: Record<string, string>,
	lockfile = "lockfileVersion: 9\n",
): string[] {
	const lines = action.split("\n");
	const start = lines.findIndex((line) => /^\s+run: \|$/u.test(line));
	assert.ok(start >= 0);
	const script: string[] = [];
	for (const line of lines.slice(start + 1)) {
		if (line.trim() && !line.startsWith("        ")) break;
		script.push(line.slice(8));
	}
	const root = mkdtempSync(join(tmpdir(), "hobo-pnpm-store-action-"));
	try {
		const output = join(root, "output");
		const githubEnv = join(root, "env");
		const pnpm = join(root, "pnpm");
		writeFileSync(output, "");
		writeFileSync(githubEnv, "");
		writeFileSync(join(root, "pnpm-lock.yaml"), lockfile);
		writeFileSync(
			pnpm,
			"#!/bin/sh\nprintf '%s\\n' /home/runner/.local/share/pnpm/store/v10\n",
		);
		chmodSync(pnpm, 0o755);
		execFileSync("bash", ["-c", script.join("\n")], {
			env: {
				PATH: `${root}:${dirname(process.execPath)}:/usr/bin:/bin`,
				GITHUB_OUTPUT: output,
				GITHUB_ENV: githubEnv,
				GITHUB_WORKSPACE: root,
				RUNNER_ENVIRONMENT: "self-hosted",
				COLD_SELF_HOSTED_CACHE: "false",
				CACHE_MODE: "restore",
				...env,
			},
		});
		return readFileSync(output, "utf8").trim().split("\n");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

describe("pnpm store cache selection", () => {
	it("keeps the cold self-hosted fallback opt-in and restore-only", () => {
		assert.deepEqual(resolveStore({}), ["use-cache=false"]);
		assert.deepEqual(
			resolveStore({ COLD_SELF_HOSTED_CACHE: "true" }),
			cacheOutputs,
		);
		assert.deepEqual(
			resolveStore({ COLD_SELF_HOSTED_CACHE: "true", CACHE_MODE: "save" }),
			["use-cache=false"],
		);
	});

	it("offers the compact seed only on a cold worker, with the same exact key for save and restore", () => {
		assert.deepEqual(resolveStore({ COMPACT: "true" }), [
			"compact=true",
			"use-cache=false",
		]);
		assert.deepEqual(
			resolveStore({ COMPACT: "true", HOBO_CI_PNPM_STORE_DIR: "/mnt/pnpm" }),
			["use-cache=false"],
		);
		assert.deepEqual(
			resolveStore({ COMPACT: "true", RUNNER_ENVIRONMENT: "github-hosted" }),
			["compact=true", ...cacheOutputs],
		);
		assert.equal(
			action.split(
				"key: hobo-small-v10-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('pnpm-lock.yaml') }}",
			).length - 1,
			2,
		);
		assert.match(action, /if: steps.small.outputs.cache-hit == 'true'/u);
	});

	it("probes the hosted seed without restoring or publishing a full store", () => {
		const prewarm = {
			RUNNER_ENVIRONMENT: "github-hosted",
			CACHE_MODE: "prewarm",
			GITHUB_REF: "refs/heads/main",
		};
		assert.deepEqual(resolveStore(prewarm), [
			"use-cache=false",
			"prewarm=true",
		]);
		for (const env of [
			{ GITHUB_REF: "refs/heads/topic" },
			{ HOBO_CI_PNPM_STORE_MOUNTED: "1" },
			{ RUNNER_ENVIRONMENT: "self-hosted" },
		]) {
			assert.deepEqual(resolveStore({ ...prewarm, ...env }), [
				"use-cache=false",
			]);
		}
		assert.ok(action.includes("lookup-only: ${{ inputs.mode == 'prewarm' }}"));
		assert.match(
			action,
			/if: steps\.store\.outputs\.prewarm == 'true' && steps\.small\.outputs\.cache-hit != 'true'/u,
		);
		assert.match(
			action,
			/Save small packages from main\s+if: .*github\.ref == 'refs\/heads\/main'.*steps\.seed\.outputs\.compact == 'true'/u,
		);
	});

	it("keeps the full store available on a compact miss without restoring it twice", () => {
		for (const runner of ["github-hosted", "self-hosted"]) {
			const lane = {
				COMPACT: "true",
				COLD_SELF_HOSTED_CACHE: "true",
				RUNNER_ENVIRONMENT: runner,
			};
			assert.deepEqual(resolveStore(lane), ["compact=true", ...cacheOutputs]);
			assert.deepEqual(
				resolveStore({ ...lane, HOBO_CI_PNPM_STORE_MOUNTED: "1" }),
				["use-cache=false"],
			);
		}
		assert.deepEqual(
			resolveStore({
				COMPACT: "true",
				RUNNER_ENVIRONMENT: "github-hosted",
				CACHE_MODE: "save",
			}),
			cacheOutputs,
		);
		assert.match(
			action,
			/Restore pnpm store seeded by main\s+if: .*steps\.small\.outputs\.cache-hit != 'true'/u,
		);
		const provider = readFileSync(
			".github/actions/provider-setup/action.yml",
			"utf8",
		);
		assert.ok(!provider.includes("/actions/pnpm-store"));
		assert.ok(provider.includes('cold-self-hosted-cache: "true"'));
		assert.ok(provider.includes("preferred-job: pricing-pricing"));
		assert.ok(provider.includes("main-build-platform:"));
		assert.ok(provider.includes("HOBO_CI_PROVIDER: ${{ github.job }}"));
	});

	it("keeps mounted stores ahead of the optional cache", () => {
		for (const env of [
			{ HOBO_CI_PNPM_STORE_MOUNTED: "1" },
			{ HOBO_CI_PNPM_STORE_DIR: "/pnpm-store" },
		]) {
			assert.deepEqual(
				resolveStore({ COLD_SELF_HOSTED_CACHE: "true", ...env }),
				["use-cache=false"],
			);
		}
	});

	it("continues to use the cache on hosted runners", () => {
		assert.deepEqual(
			resolveStore({ RUNNER_ENVIRONMENT: "github-hosted" }),
			cacheOutputs,
		);
	});

	it("prefers a dedicated plugin store and falls back to the workspace store on a miss", () => {
		const host = { RUNNER_ENVIRONMENT: "github-hosted", PLUGIN_ONLY: "true" };
		for (const mode of ["restore", "save"])
			assert.deepEqual(resolveStore({ ...host, CACHE_MODE: mode }), [
				...cacheOutputs,
				"prefix=plugin-",
			]);
		assert.match(action, /restore-keys: \|\s+pnpm-store-/u);
	});
	it("preserves the single-file Actions cache key for both restore and save", () => {
		const host = { RUNNER_ENVIRONMENT: "github-hosted" };
		assert.deepEqual(
			resolveStore({ ...host, CACHE_MODE: "save" }),
			cacheOutputs,
		);
		assert.equal(
			resolveStore(host, "lockfileVersion: 10\n").at(-1),
			"lockfile-hash=c3e437719d67191fdf74bcea4028e6e5352d0c8e23e9478384f1c22bf7726a4a",
		);
		assert.equal(
			action.split(
				"key: ${{ steps.store.outputs.prefix }}pnpm-store-${{ runner.os }}-${{ steps.store.outputs.lockfile-hash }}",
			).length - 1,
			2,
		);
	});
});
