import assert from "node:assert/strict";
import { loadLanes, plan } from "../../../../scripts/ci/ci-lanes.mts";
import { skipProviderPush } from "../../../../scripts/ci/provider-push.mts";

const providers = [
	"aws-emulator",
	"cloudflare-container",
	"cloudflare-workerd",
];
const lanes = loadLanes().filter(
	(l) => providers.includes(l.id) || l.id === "release-contract",
);
assert.equal(lanes.length, 4);
const checks = [
	"actions:lint",
	"test:root",
	"test:scripts",
	"typecheck:root",
	"typecheck:skills",
];
const scripts = {
	...Object.fromEntries(checks.map((id) => [id, "before"])),
	prepare: "install",
};
const manifest = JSON.stringify({ scripts });
const turbo = (dep: string) =>
	JSON.stringify({
		tasks: { "//#typecheck:root": { dependsOn: [dep + "#build"] } },
	});
let cases = 0;
for (let mask = 1; mask < 2 ** checks.length; mask++) {
	const next = {
		...scripts,
		...Object.fromEntries(
			checks.filter((_, i) => mask & (1 << i)).map((id) => [id, "after"]),
		),
	};
	const valid = JSON.stringify({ scripts: next });
	for (const head of [
		valid,
		undefined,
		"{",
		manifest,
		JSON.stringify({ scripts: { ...next, prepare: "changed" } }),
		JSON.stringify({ scripts: { ...next, unknown: "added" } }),
		JSON.stringify({ scripts: { ...next, "test:root": undefined } }),
		JSON.stringify({ scripts: { ...next, "test:root": null } }),
		JSON.stringify({ scripts: next, dependencies: { lib: "1" } }),
	]) {
		for (const extra of [
			"docs/ci/lanes.md",
			"turbo.json",
			"pnpm-lock.yaml",
			"packages/internal/providers/cloud/aws-yard/src/index.ts",
		]) {
			const changed = ["package.json", extra];
			const readRootFile = (path: string, side: string) =>
				path === "turbo.json" ? turbo(side) : side === "base" ? manifest : head;
			const { planned } = plan({
				lanes,
				changed,
				readRootFile,
				event: "pull_request",
				attestedJobs: [],
				scope: () => ({ needed: true, reason: "provider inputs" }),
				targetSeconds: 480,
				maxBuckets: 16,
				cpus: 4,
			});
			for (const lane of lanes) {
				const needed =
					head !== valid ||
					extra === "pnpm-lock.yaml" ||
					lane.id === "release-contract" ||
					(lane.id === "aws-emulator" && extra.endsWith("index.ts"));
				assert.equal(
					planned.includes(lane.id),
					needed,
					`PR ${lane.id} ${extra} ${mask}`,
				);
				assert.equal(
					skipProviderPush(lane, changed, readRootFile),
					!needed,
					`push ${lane.id} ${extra} ${mask}`,
				);
				cases++;
			}
		}
	}
}
console.log(
	`Checked ${cases} provider and release decisions on both PR and push paths`,
);
