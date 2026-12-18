import assert from "node:assert/strict";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { syncProviderPaths } from "../ci/provider-paths.mts";

test("detects drift and restores ordered provider paths without rewriting other workflow fields", () => {
	const root = mkdtempSync(join(tmpdir(), "hobo-provider-paths-"));
	try {
		for (const lane of [
			"aws-emulator",
			"cloudflare-workerd",
			"cloudflare-container",
			"pricing-gate",
		]) {
			const job = lane === "pricing-gate" ? "pricing-ci" : lane;
			for (const file of [
				`scripts/ci/lanes/${lane}.json`,
				`.github/workflows/${job}.yml`,
			]) {
				const target = join(root, file);
				mkdirSync(dirname(target), { recursive: true });
				copyFileSync(file, target);
			}
		}
		syncProviderPaths(root);
		const path = join(root, ".github/workflows/pricing-ci.yml");
		const workflow = readFileSync(path, "utf8").replace(
			/^name: .*$/mu,
			"name: local",
		);
		const line = '      - "tools/rivet-composition/**"\n';
		assert.ok(workflow.includes(line));
		writeFileSync(path, workflow.replace(line, ""));
		assert.throws(() => syncProviderPaths(root), /pricing-ci\.yml/u);
		syncProviderPaths(root, true);
		assert.equal(readFileSync(path, "utf8"), workflow);
		syncProviderPaths(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
