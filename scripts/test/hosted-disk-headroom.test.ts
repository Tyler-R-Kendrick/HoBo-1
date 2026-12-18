import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { depsBuildDockerReserve } from "../../packages/internal/providers/ci/gh-actions/src/isolated-worker/deps-build-docker-reserve.js";
import { runnerDiskHeadroomBytes } from "../lib/runner-job-disk-prune.mts";

const root = process.cwd();
const action = readFileSync(
	join(root, ".github/actions/hosted-disk-headroom/action.yml"),
	"utf8",
);
const workflow = readFileSync(
	join(root, ".github/workflows/release-hobo.yml"),
	"utf8",
);

function headroom(...args: string[]) {
	const run = spawnSync(
		"node",
		[
			"--experimental-strip-types",
			"--no-warnings",
			"--import",
			join(root, "scripts/lib/ts-source-resolve.mts"),
			join(root, "scripts/ci/hosted-disk-headroom.mts"),
			...args,
		],
		{ cwd: root, encoding: "utf8" },
	);
	expect(run.status).toBe(0);
	return run.stdout.trim().split(/\s+/u).map(Number);
}

function runScript() {
	const body = action.slice(action.indexOf("run: |\n") + "run: |\n".length);
	return body
		.split("\n")
		.map((line) => line.replace(/^ {8}/u, ""))
		.join("\n");
}

function cleanup(avail: string) {
	return spawnSync(
		"bash",
		[
			"-c",
			`
node() { echo "210000 38869454029"; }
df() { echo 'IFree Avail'; echo "${avail}"; }
sudo() { echo "removed $3" >&2; }
${runScript()}
`,
		],
		{ encoding: "utf8", env: { PATH: process.env.PATH, DEPS_BUILD: "true" } },
	);
}

describe("hosted disk headroom", () => {
	it("needs the release disk guard's headroom", () => {
		expect(headroom()).toEqual([0, runnerDiskHeadroomBytes(undefined)]);
	});

	it("adds the deps rebuild reserve for jobs that may rebuild deps", () => {
		const reserve = depsBuildDockerReserve();
		expect(headroom("--deps-build")).toEqual([
			reserve.dockerDataRoot,
			reserve.dockerDataRootBytes + runnerDiskHeadroomBytes(undefined),
		]);
	});

	it("removes nothing when the root disk already has headroom", () => {
		const result = cleanup("900000 94000000000");
		expect(result.status).toBe(0);
		expect(result.stderr).not.toMatch(/removed/u);
		expect(result.stdout).toMatch(/nothing removed/u);
	});

	it("removes every hosted toolchain when bytes or inodes run short", () => {
		for (const avail of ["900000 109", "12 94000000000"]) {
			const result = cleanup(avail);
			expect(result.status).toBe(0);
			const removed = result.stderr.match(/^removed .+$/gmu) ?? [];
			expect(removed.sort()).toEqual(
				[
					"/opt/ghc",
					"/opt/hostedtoolcache/CodeQL",
					"/usr/local/.ghcup",
					"/usr/local/lib/android",
					"/usr/local/share/boost",
					"/usr/local/share/powershell",
					"/usr/share/dotnet",
				].map((dir) => `removed ${dir}`),
			);
		}
	});

	it("is the only disk cleanup in the release workflow", () => {
		expect(workflow).not.toMatch(/sudo rm -rf \/usr/u);
		expect(workflow.match(/hosted-disk-headroom/gu)).toHaveLength(5);
	});
});
