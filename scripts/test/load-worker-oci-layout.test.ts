import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { membersAfterBaseLayers } from "../ci/load-worker-oci-layout.mts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function blob(layout: string, data: string): string {
	const digest = `sha256:${createHash("sha256").update(data).digest("hex")}`;
	mkdirSync(join(layout, "blobs", "sha256"), { recursive: true });
	writeFileSync(join(layout, "blobs", "sha256", digest.slice(7)), data);
	return digest;
}

function layout(layerNames: readonly string[]): string {
	const dir = mkdtempSync(join(tmpdir(), "worker-layout-"));
	dirs.push(dir);
	const config = blob(dir, "{}");
	const layers = layerNames.map((name) => ({ digest: blob(dir, name) }));
	const manifest = blob(
		dir,
		JSON.stringify({ config: { digest: config }, layers }),
	);
	writeFileSync(
		join(dir, "index.json"),
		JSON.stringify({ manifests: [{ digest: manifest }] }),
	);
	return dir;
}

describe("membersAfterBaseLayers", () => {
	it("keeps the manifest, config and only the layers after the base's", () => {
		const dir = layout(["base-a", "base-b", "tool-node", "tool-pnpm"]);
		const plan = membersAfterBaseLayers(dir, 2);
		const path = (data: string) =>
			`blobs/sha256/${createHash("sha256").update(data).digest("hex")}`;
		expect(plan.members).toEqual([
			"index.json",
			"oci-layout",
			plan.digest.replace("sha256:", "blobs/sha256/"),
			path("{}"),
			path("tool-node"),
			path("tool-pnpm"),
		]);
	});

	it("refuses a layout that adds nothing to its base", () => {
		expect(() => membersAfterBaseLayers(layout(["base-a"]), 1)).toThrow(
			/not more than its base's 1/u,
		);
	});
});
