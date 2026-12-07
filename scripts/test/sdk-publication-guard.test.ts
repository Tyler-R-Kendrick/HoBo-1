import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";

const workflow = readFileSync(
	join(import.meta.dirname, "../../.github/workflows/release-hobo.yml"),
	"utf8",
);

function job(id: string): string {
	const start = workflow.indexOf(`\n  ${id}:\n`);
	assert.notEqual(start, -1, `release-hobo.yml has no ${id} job`);
	const rest = workflow.slice(start + 1);
	const next = rest.slice(1).search(/\n {2}[a-z0-9_-]+:\n/u);
	return next === -1 ? rest : rest.slice(0, next + 1);
}

const guard = job("release-npm-required");
const guardRelay = job("relay-release-npm-required");
const script = guard.split("        run: |\n")[1] ?? "";
const met = Array.from({ length: 8 }, () => "success").join(" ");

function runGuard(env: Record<string, string>) {
	return spawnSync("bash", ["-e", "-c", script], {
		env: { PATH: "/usr/bin:/bin", SDK_TAG: "false", ...env },
		encoding: "utf8",
	});
}

test("the SDK publication gate runs for every train that would publish npm", () => {
	assert.match(
		guardRelay,
		/needs\.release-main-train-gate\.outputs\.run == 'true'/,
	);
	assert.match(guardRelay, /startsWith\(github\.ref, 'refs\/tags\/sdk-v'\)/);
	assert.match(
		guardRelay,
		/github\.event_name == 'workflow_dispatch' && inputs\.push_images/,
	);
	assert.doesNotMatch(guardRelay, /vars\./);
	assert.doesNotMatch(guard, /vars\./);
	assert.match(
		guard,
		/\n {4}if: \$\{\{ !cancelled\(\) && needs\.relay-release-npm-required\.result == 'success' \}\}\n/u,
	);
	assert.match(
		guard,
		/\n {4}runs-on: \$\{\{ needs\.relay-release-npm-required\.outputs\.runner \}\}\n/u,
	);
	const npm = job("relay-release-npm");
	for (const need of [
		"route",
		"release-main-train-gate",
		"release-oci-build-tag",
		"release-oci-build-cli",
		"release-oci-build-mcp",
		"release-hobo-cli",
		"release-hobo-integration",
	]) {
		assert.match(npm, new RegExp(`needs\\.${need}\\.result == 'success'`));
		assert.match(
			guard,
			new RegExp(`\\$\\{\\{ needs\\.${need}\\.result \\}\\}`),
		);
	}
	assert.match(
		guard,
		/needs\.release-main-train-gate\.outputs\.run == 'true' && 'success' \|\| needs\.release-contract\.result/,
	);
	assert.ok(script);
});

function needsOf(text: string): string[] {
	return (
		/\n    needs: \[([^\]]*)\]/u
			.exec(text)?.[1]
			?.split(",")
			.map((need) => need.trim()) ?? []
	).sort();
}

test("the gate mirrors every clause of release-npm's condition except the switch", () => {
	const npm = job("relay-release-npm");
	const condition = /\n    if: >-\n((?:      .*\n)+)/u
		.exec(npm)?.[1]
		?.replace(/\s+/gu, " ")
		.trim();
	assert.equal(
		condition,
		[
			"!cancelled() &&",
			"needs.route.result == 'success' &&",
			"vars.HOBO_NPM_PUBLISH == 'true' &&",
			"needs.release-main-train-gate.result == 'success' &&",
			"needs.release-oci-build-tag.result == 'success' &&",
			"needs.release-oci-build-cli.result == 'success' &&",
			"needs.release-oci-build-mcp.result == 'success' &&",
			"needs.release-hobo-integration.result == 'success' &&",
			"( needs.release-main-train-gate.outputs.run == 'true' || startsWith(github.ref, 'refs/tags/sdk-v') || (github.event_name == 'workflow_dispatch' && inputs.push_images) ) &&",
			"( needs.release-main-train-gate.outputs.run == 'true' || needs.release-contract.result == 'success' ) &&",
			"needs.release-hobo-cli.result == 'success'",
		].join(" "),
	);
	assert.deepEqual(
		needsOf(guardRelay).filter((need) => need !== "release-npm"),
		needsOf(npm),
	);
	assert.deepEqual(
		needsOf(guard),
		[...needsOf(guardRelay), "relay-release-npm-required"].sort(),
	);
	assert.deepEqual(
		needsOf(job("release-npm")),
		[...needsOf(npm), "relay-release-npm"].sort(),
	);
	const prerequisites = /PREREQUISITES: >-\n((?:            .*\n)+)/u
		.exec(guard)?.[1]
		?.trim()
		.split(/\s*\n\s*/u);
	assert.equal(prerequisites?.length, 8);
});

test("the gate passes a published SDK and an owner switch-off, and fails anything else", () => {
	assert.equal(runGuard({ NPM_RESULT: "success" }).status, 0);
	const off = runGuard({ NPM_RESULT: "skipped", PREREQUISITES: met });
	assert.equal(off.status, 0);
	assert.match(off.stdout, /::notice title=npm not published::/u);
	assert.equal(runGuard({}).status, 1);
	assert.equal(
		runGuard({ NPM_RESULT: "failure", PREREQUISITES: met }).status,
		1,
	);
	assert.equal(
		runGuard({ NPM_RESULT: "cancelled", PREREQUISITES: met }).status,
		1,
	);
	assert.equal(
		runGuard({
			NPM_RESULT: "skipped",
			PREREQUISITES: met.replace(/success$/u, "failure"),
		}).status,
		1,
	);
	assert.equal(
		runGuard({
			NPM_RESULT: "skipped",
			PREREQUISITES: met.split(" ").slice(1).join(" "),
		}).status,
		1,
	);
	assert.equal(runGuard({ NPM_RESULT: "skipped" }).status, 1);
	assert.equal(
		runGuard({
			NPM_RESULT: "skipped",
			PREREQUISITES: met,
			SDK_TAG: "true",
		}).status,
		1,
	);
	assert.equal(
		runGuard({ NPM_RESULT: "skipped", PREREQUISITES: met, SDK_TAG: "" }).status,
		1,
	);
	assert.equal(runGuard({ NPM_RESULT: "success", SDK_TAG: "true" }).status, 0);
	assert.match(
		guard,
		/SDK_TAG: \$\{\{ startsWith\(github\.ref, 'refs\/tags\/sdk-v'\) \}\}/u,
	);
});

test("release tags require the SDK publication gate except an independent CLI tag", () => {
	const main = job("relay-release-tag");
	const independent = job("relay-release-github");
	assert.match(main, /needs\.release-npm-required\.result == 'success' &&/);
	assert.match(main, /needs: \[[^\]]*release-npm-required/);
	assert.match(
		independent,
		/\(startsWith\(github\.ref, 'refs\/tags\/cli-v'\) \|\| needs\.release-npm-required\.result == 'success'\) &&/,
	);
	assert.match(independent, /needs: \[[^\]]*release-npm-required/);
	assert.doesNotMatch(main, /vars\./);
	assert.doesNotMatch(independent, /vars\./);
	assert.match(
		job("release-tag"),
		/needs: \[relay-release-tag, [^\]]*release-npm-required/,
	);
	assert.match(
		job("release-github"),
		/needs: \[relay-release-github, [^\]]*release-npm-required/,
	);
});
