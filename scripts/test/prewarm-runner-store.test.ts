import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { asObject } from "../ci/attestation.mts";
import {
	compactPnpmStore,
	prewarmRunnerStore,
	type StoreFetch,
	sharedPnpmStore,
} from "../ci/prewarm-runner-store.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();

const root = new URL("../../", import.meta.url).pathname;
const lockfile = join(root, "pnpm-lock.yaml");
const workflow = readFileSync(
	join(root, ".github/workflows/runner-cache-prewarm.yml"),
	"utf8",
);

type FetchCall = Readonly<{
	args: readonly string[];
	cwd: string;
	lockfile: string;
}>;

function recordingFetch(status: number) {
	const calls: FetchCall[] = [];
	const fetch: StoreFetch = (args, cwd) => {
		for (const [, path] of readFileSync(lockfile, "utf8").matchAll(
			/^ +path: (patches\/[^\s]+)$/gmu,
		)) {
			assert.ok(path);
			assert.deepEqual(
				readFileSync(join(cwd, path)),
				readFileSync(join(root, path)),
			);
		}
		calls.push({
			args,
			cwd,
			lockfile: readFileSync(join(cwd, "pnpm-lock.yaml"), "utf8"),
		});
		return status;
	};
	return { calls, fetch };
}

describe("runner store prewarm", () => {
	it("fetches into the box worker's host-mounted store", () => {
		assert.equal(
			sharedPnpmStore({
				HOBO_CI_PNPM_STORE_MOUNTED: "1",
				npm_config_store_dir: "/pnpm-store",
			}),
			"/pnpm-store",
		);
	});

	it("fetches into an ARC node's store only when the pod can write it", () => {
		const env = { HOBO_CI_PNPM_STORE_DIR: "/pnpm-store" };
		assert.equal(
			sharedPnpmStore(env, () => true),
			"/pnpm-store",
		);
		assert.equal(
			sharedPnpmStore(env, () => false),
			undefined,
		);
	});

	it("ignores a store directory no fleet runner shares", () => {
		assert.equal(
			sharedPnpmStore({ npm_config_store_dir: "/home/runner/store" }),
			undefined,
		);
		assert.equal(
			sharedPnpmStore({ HOBO_CI_PNPM_STORE_DIR: "relative/store" }, () => true),
			undefined,
		);
	});

	it("runs pnpm fetch for the committed lockfile and its patches into the shared store", () => {
		const { fetch, calls } = recordingFetch(0);
		const lines: string[] = [];
		const status = prewarmRunnerStore({
			env: { HOBO_CI_PNPM_STORE_DIR: "/pnpm-store" },
			lockfile,
			storeWritable: () => true,
			fetch,
			log: (line) => lines.push(line),
		});
		assert.equal(status, 0);
		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0]?.args, [
			"fetch",
			"--frozen-lockfile",
			"--ignore-scripts",
			"--store-dir",
			"/pnpm-store",
		]);
		assert.equal(calls[0]?.lockfile, readFileSync(lockfile, "utf8"));
		assert.equal(existsSync(calls[0]?.cwd ?? ""), false);
		assert.ok(lines.some((line) => line.includes("/pnpm-store")));
	});

	it("copies only complete small packages and preserves executable blobs in the main seed", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-seed-"));
		try {
			const index = join(dir, "v10/index/aa");
			const target = join(dir, "compact");
			const blob = `v10/files/ab/${"ab".repeat(63)}-exec`;
			mkdirSync(index, { recursive: true });
			mkdirSync(dirname(join(dir, blob)), { recursive: true });
			writeFileSync(join(dir, blob), "binary");
			const integrity = `sha512-${Buffer.alloc(64, 0xab).toString("base64")}`;
			for (const [key, size, mode] of [
				["bin", 6, 0o755],
				["missing", 6, 0o644],
				["large", 1048577, 0o755],
			]) {
				writeFileSync(
					join(index, `${key}.json`),
					JSON.stringify({ files: { tool: { integrity, mode, size } } }),
				);
			}
			assert.equal(compactPnpmStore(dir, target), 1);
			assert.equal(readFileSync(join(target, blob), "utf8"), "binary");
			assert.ok(existsSync(join(target, "v10/index/aa/bin.json")));
			for (const key of ["missing", "large"])
				assert.ok(!existsSync(join(target, `v10/index/aa/${key}.json`)));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("passes a failed fetch's status on", () => {
		const { fetch } = recordingFetch(3);
		assert.equal(
			prewarmRunnerStore({
				env: {
					HOBO_CI_PNPM_STORE_MOUNTED: "1",
					npm_config_store_dir: "/pnpm-store",
				},
				lockfile,
				fetch,
				log: () => undefined,
			}),
			3,
		);
	});

	it("succeeds without fetching on a runner with no shared store", () => {
		const { fetch, calls } = recordingFetch(1);
		assert.equal(
			prewarmRunnerStore({ env: {}, lockfile, fetch, log: () => undefined }),
			0,
		);
		assert.equal(calls.length, 0);
	});

	it("loads the prewarm entry point with only the self-hosted sparse checkout", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-prewarm-checkout-"));
		try {
			for (const match of workflow.matchAll(
				/^ {12}(scripts\/[a-z0-9./-]+)$/gmu,
			)) {
				const path = match[1];
				assert.ok(path && !path.includes(".."));
				const dest = join(dir, path);
				mkdirSync(dirname(dest), { recursive: true });
				copyFileSync(join(root, path), dest);
			}
			execFileSync(
				process.execPath,
				[
					"--experimental-strip-types",
					"--input-type=module",
					"-e",
					'import "./scripts/ci/prewarm-runner-store.mts";',
				],
				{ cwd: dir },
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("publishes the compact seed on GitHub even when the fleet prewarm uses another cache", () => {
		const hosted = workflow.split("\n  relay-hosted-store:")[1] ?? "";
		assert.match(hosted, /if: github\.ref == 'refs\/heads\/main'/u);
		assert.match(hosted, /github: ubuntu-latest/u);
		assert.ok(
			hosted.includes(
				"runs-on: ${{ needs.relay-hosted-store.outputs.runner }}",
			),
		);
		assert.match(hosted, /actions\/pnpm-store\s+with:\s+mode: prewarm/u);
	});

	it("runs on the relay runner for each push to main that changes the lockfile", () => {
		assert.match(
			workflow,
			/push:\n\s+branches: \[main\]\n\s+paths:\n\s+- pnpm-lock\.yaml\n/u,
		);
		assert.ok(
			workflow.includes(
				"    needs: [relay-pnpm-store]\n    if: ${{ !cancelled() && needs.relay-pnpm-store.result == 'success' }}\n    runs-on: ${{ needs.relay-pnpm-store.outputs.runner }}\n",
			),
		);
		const triggers = workflow.split("workflow_dispatch:")[0] ?? "";
		for (const input of [
			".github/workflows/runner-cache-prewarm.yml",
			".github/actions/pnpm-store/action.yml",
			"scripts/ci/prewarm-runner-store.mts",
		])
			assert.ok(triggers.includes(`      - ${input}\n`), input);
		const request = (yaml: string, id: string) =>
			asObject(asObject(workflowDocument(yaml).jobs)?.[id])?.with;
		const fleet = request(workflow, "relay-pnpm-store");
		assert.deepEqual(fleet, { os: "linux" });
		assert.deepEqual(
			{ os: "linux", github: "ubuntu-latest" },
			request(
				readFileSync(join(root, ".github/workflows/hobo-ci.yml"), "utf8"),
				"relay-validate",
			),
		);
		assert.doesNotMatch(workflow, /hobo-trunk/u);
		assert.match(workflow, /HOBO_CI_PLUGIN_DEPENDENCIES_ONLY: "true"/u);
		assert.match(workflow, /--frozen-lockfile --ignore-scripts/u);
		assert.match(workflow, /mode: save\s+plugin-only: "true"/u);
		assert.match(workflow, /submodules: .*github-hosted/u);
		assert.match(workflow, /permissions:\n\s+contents: read\n/u);
		assert.doesNotMatch(workflow, /secrets\.|vars\./u);
		for (const path of [
			"patches/",
			"pnpm-lock.yaml",
			"pnpm-workspace.yaml",
			"scripts/checks/effect-tsgo.mts",
			"scripts/ci/affected-lanes.mts",
			"scripts/ci/ci-lanes.mts",
			"scripts/ci/dependent-tests.mts",
			"scripts/ci/job-scope.mts",
			"scripts/ci/pnpm-install.mts",
			"scripts/ci/prewarm-runner-store.mts",
			"scripts/ci/turbo-invoke.mts",
			"scripts/ci/verification-install-scope.mts",
			"scripts/ci/workflow.mts",
			"scripts/ci/workspace-test-durations.mts",
			"scripts/dev/build-workspace.mts",
			"scripts/dev/relevant-check-policy.ts",
			"scripts/lib/manual-verification-tests.mts",
			"scripts/lib/pins-error.ts",
			"scripts/lib/pins-json.ts",
			"scripts/lib/read-stdin.mts",
			"scripts/lib/turbo-concurrency.ts",
			"scripts/lib/workspace-packages.mts",
		])
			assert.ok(workflow.includes(`            ${path}\n`), path);
		assert.ok(
			workflow.includes(
				"node --experimental-strip-types --no-warnings scripts/ci/prewarm-runner-store.mts",
			),
		);
	});
});
