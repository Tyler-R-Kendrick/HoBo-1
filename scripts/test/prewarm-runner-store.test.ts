import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	prewarmRunnerStore,
	type StoreFetch,
	sharedPnpmStore,
} from "../ci/prewarm-runner-store.mts";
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

	it("runs pnpm fetch for the committed lockfile alone into the shared store", () => {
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
			"--store-dir",
			"/pnpm-store",
		]);
		assert.equal(calls[0]?.lockfile, readFileSync(lockfile, "utf8"));
		assert.equal(existsSync(calls[0]?.cwd ?? ""), false);
		assert.ok(lines.some((line) => line.includes("/pnpm-store")));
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

	it("runs on the relay runner for each push to main that changes the lockfile", () => {
		assert.match(
			workflow,
			/push:\n\s+branches: \[main\]\n\s+paths: \[pnpm-lock\.yaml\]/u,
		);
		assert.ok(
			workflow.includes(
				"    needs: [relay-pnpm-store]\n    if: ${{ !cancelled() && needs.relay-pnpm-store.result == 'success' }}\n    runs-on: ${{ needs.relay-pnpm-store.outputs.runner }}\n",
			),
		);
		assert.doesNotMatch(workflow, /hobo-trunk/u);
		assert.match(workflow, /permissions:\n\s+contents: read\n/u);
		assert.doesNotMatch(workflow, /secrets\.|vars\./u);
		for (const path of [
			"pnpm-lock.yaml",
			"scripts/ci/pnpm-install.mts",
			"scripts/ci/prewarm-runner-store.mts",
		])
			assert.ok(workflow.includes(`            ${path}\n`), path);
		assert.ok(
			workflow.includes(
				"node --experimental-strip-types --no-warnings scripts/ci/prewarm-runner-store.mts",
			),
		);
	});
});
