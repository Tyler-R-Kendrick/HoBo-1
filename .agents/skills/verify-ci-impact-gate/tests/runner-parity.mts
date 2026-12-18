import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { SELF_UPDATE_PATHS } from "../../../../packages/internal/providers/ci/gh-actions/src/isolated-worker/self-update.ts";
import { renderTestWorkspaceDeps } from "../../../../scripts/checks/test-workspace-deps.mts";
import { mainGateScope } from "../../../../scripts/ci/affected-lanes.mts";
import { planCommands } from "../../../../scripts/ci/dependent-tests.mts";
import { selectRelevantChecks } from "../../../../scripts/dev/relevant-check-policy.ts";
import { parseLockfile } from "../../../../scripts/lib/pnpm-lockfile.mts";
import { packageDirsByName } from "../../../../scripts/lib/workspace-packages.mts";

const read = (path: string) => readFileSync(path, "utf8");
const lock = parseLockfile(read("pnpm-lock.yaml"));
function sameInstance(name: string, owners: string[]) {
	const instances = owners.map((owner) => {
		const importer = lock.importers.get(owner);
		assert.ok(importer, owner);
		const version = new Map(importer.deps).get(name);
		assert.ok(version, owner + " must resolve " + name);
		return version;
	});
	assert.equal(
		new Set(instances).size,
		1,
		name + " has divergent peer contexts across " + owners.join(", "),
	);
}
sameInstance("alchemy", [
	"packages/internal/providers/iac/alchemy-contracts",
	"packages/internal/providers/cloud/aws-yard",
	"packages/internal/providers/cloud/cloudflare-yard",
]);
sameInstance("rivetkit", [
	"tools/rivet-composition",
	"packages/internal/providers/iac/alchemy-rivet",
]);

const packages = packageDirsByName();
const runtime = new Set(["@hobo/ci-gh-actions"]);
for (const name of runtime) {
	const dir = packages.get(name);
	assert.ok(dir, name);
	const watched = dir.startsWith("external/ts-autocode/")
		? "external/ts-autocode"
		: dir;
	assert.ok(
		SELF_UPDATE_PATHS.includes(watched),
		"Runner misses runtime changes to " + dir,
	);
	const manifest = JSON.parse(read(join(dir, "package.json")));
	for (const [dependency, range] of Object.entries({
		...manifest.dependencies,
		...manifest.optionalDependencies,
	})) {
		if (typeof range === "string" && range.startsWith("workspace:"))
			runtime.add(dependency);
	}
}

const externalRules = z.array(z.union([z.string(), z.instanceof(RegExp)]));
for (const filename of [
	"vitest.config.ts",
	"vitest.release-integration.config.ts",
]) {
	const url = new URL("../../../../apps/cli/" + filename, import.meta.url);
	const config = await import(url.href);
	const rules = externalRules.parse(
		config.default?.test?.server?.deps?.external,
	);
	const external = (name: string) => {
		const dir = packages.get(name);
		assert.ok(dir, name);
		const path = "/repo/" + dir + "/dist/index.js";
		return rules.some((rule) =>
			typeof rule === "string" ? path.includes(rule) : rule.test(path),
		);
	};
	assert.equal(external("@hobo/commands"), false);
	assert.equal(external("@hobo/app-loader"), false);
	assert.equal(external("@hobo/core"), true);
}

const runner = "packages/internal/providers/ci/gh-actions/deploy/ci-runner";
const tar = read(join(runner, "build.sh")).match(
	/tar -C "\$\{root\}" -cf - ([^\\\n]+)/u,
);
assert.ok(tar?.[1]);
const archive = execFileSync("tar", [
	"-cf",
	"-",
	...tar[1].trim().split(/\s+/u),
]);
const files = new Set(
	execFileSync("tar", ["-tf", "-"], { input: archive, encoding: "utf8" }).split(
		"\n",
	),
);
const tracked = execFileSync("git", ["ls-files", ".mise/locks"], {
	encoding: "utf8",
})
	.trim()
	.split("\n");
assert.ok(tracked.some((path) => path.endsWith("/aube-lock.yaml")));
for (const path of ["mise.toml", "mise.lock", ...tracked])
	assert.ok(files.has(path), path + " missing from runner archive");
assert.match(
	read(join(runner, "Dockerfile.monolithic")),
	/^COPY \.mise\/locks\/ \.mise\/locks\/$/mu,
);

const [all] = planCommands(
	{ mode: "all", reason: "lockfile" },
	[],
	"100%",
	() => [],
);
for (const dir of ["tools/agent-skills", "tools/ci-guard"])
	assert.ok(all?.includes("--filter=!./" + dir));
const base = "refs/remotes/origin/main";
const promotion = selectRelevantChecks({
	files: [
		runner + "/build.sh",
		"scripts/test/ci-runner-image-contract.test.ts",
	],
	base,
	promotion: true,
	workspaceTestsCoveredExternally: true,
});
assert.ok(
	promotion.checks.some(
		({ args }) =>
			args.includes("docs:freshness") && args.includes("--base=" + base),
	),
);
console.log(
	"Checked runner archive, " +
		runtime.size +
		" watched packages, provider peers, CLI loader, manual exclusions and promotion base",
);

assert.equal(mainGateScope(["pnpm-lock.yaml"]).mode, "repo-wide");
const wide = read(".mise/tasks/fabric.toml")
	.split('["ci:check-wide"]')[1]
	?.split("\n[")[0];
assert.ok(wide?.includes('"pnpm run lint:test-deps"'));
const dependencies = renderTestWorkspaceDeps(process.cwd(), [], "true");
assert.equal(dependencies.exitCode, 0, dependencies.stderr);
