import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parsePins } from "../lib/pins.ts";
import { gitlinkOf, modulesUrl, sameRepo } from "../lib/pins-git.ts";
import { REPO_ROOT } from "./support/pins-support.ts";

const read = (path: string): string =>
	readFileSync(join(REPO_ROOT, path), "utf8");

function jobText(workflow: string, job: string): string {
	const lines = workflow.split("\n");
	const rest = lines.slice(lines.indexOf(`  ${job}:`) + 1);
	const end = rest.findIndex((line) => /^ {2}[A-Za-z0-9_-]+:$/u.test(line));
	return rest.slice(0, end === -1 ? rest.length : end).join("\n");
}

const BOOTSTRAP =
	"node --experimental-strip-types scripts/dev/bootstrap-siblings.mts";

describe("pins wiring", () => {
	const scripts = JSON.parse(read("package.json")).scripts;

	it("pins:status, pins:fetch and pins:bump are the script's three verbs", () => {
		assert.equal(scripts["pins:status"], `${BOOTSTRAP} --status`);
		assert.equal(scripts["pins:fetch"], `${BOOTSTRAP} --fetch`);
		assert.equal(scripts["pins:bump"], `${BOOTSTRAP} --bump`);
	});

	it("setup initialises the pins before it installs, so the submodule exists first", () => {
		const parts = String(scripts.setup).split(" && ");
		assert.equal(parts[0], BOOTSTRAP);
		assert.deepEqual(parts.slice(1), [
			"bash scripts/dev/bootstrap.sh --project-only",
			"pnpm run install:check",
		]);
	});

	it("a missing submodule is remedied with pins:fetch, not a hand-typed git command", () => {
		const cli = read("scripts/dev/cli.ts");
		assert.match(cli, /pnpm run pins:fetch ts-autocode/);
		assert.doesNotMatch(
			cli,
			/git submodule update --init external\/ts-autocode/,
		);
	});

	it("PR lane bucket jobs check the pins after checkout and before installing or running lanes", () => {
		const fabric = read("scripts/test/fixtures/legacy-hobo-fabric.yml");
		for (const name of ["lanes", "lanes-privileged"])
			assert.match(
				jobText(fabric, name),
				/^ {4}uses: \.\/\.github\/workflows\/lane-bucket\.yml$/mu,
				`${name}: runs the lane bucket workflow`,
			);
		const job = jobText(read(".github/workflows/lane-bucket.yml"), "lane");
		const checkout = job.indexOf("actions/checkout@");
		const status = job.indexOf(`run: ${BOOTSTRAP} --status --offline`);
		const install = job.indexOf("scripts/ci/pnpm-install.mts");
		const lanes = job.indexOf("scripts/ci/ci-lanes.mts run");
		assert.ok(checkout >= 0 && status > checkout, "status follows checkout");
		assert.ok(install > status, "status precedes pnpm install");
		assert.ok(lanes > install, "lanes run after the install");
		assert.ok(
			job.includes("runs-on: ${{ needs.relay-lane.outputs.runner }}"),
			"the bucket runs on its relay runner",
		);
	});

	it("the setup docs name the three verbs", () => {
		for (const doc of ["README.md", "CONTRIBUTING.md", "AGENTS.md"]) {
			const text = read(doc);
			for (const verb of ["pins:status", "pins:fetch", "pins:bump"]) {
				assert.ok(text.includes(verb), `${doc} mentions ${verb}`);
			}
		}
	});
});

describe("the committed manifest", () => {
	const pins = parsePins(read("tools/pins/siblings.json"));

	it("names every submodule .gitmodules registers, at the same repository", () => {
		for (const [name, pin] of Object.entries(pins.git)) {
			const recorded = modulesUrl(REPO_ROOT, pin.path);
			assert.ok(
				recorded !== null,
				`${name}: ${pin.path} is registered in .gitmodules`,
			);
			assert.ok(
				sameRepo(recorded, pin.repo),
				`${name}: ${recorded} is ${pin.repo}`,
			);
		}
		const registered = read(".gitmodules").match(/^\s*path = (.+)$/gmu) ?? [];
		assert.equal(
			registered.length,
			Object.keys(pins.git).length,
			".gitmodules registers exactly the git pins",
		);
	});

	it("pins ts-autocode at a full commit id in the index", () => {
		assert.match(
			gitlinkOf(REPO_ROOT, "external/ts-autocode"),
			/^[0-9a-f]{40}$/u,
		);
	});
});
