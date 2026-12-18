import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { z } from "zod";
import { listPackageDirs, REPO_ROOT } from "../lib/workspace-packages.mts";

describe("workspace package names", () => {
	it("names every workspace package so changesets and turbo can address it", () => {
		const NamedManifest = z.object({ name: z.string().min(1) });
		const unnamed = listPackageDirs(REPO_ROOT).filter(
			(dir) =>
				!NamedManifest.safeParse(
					JSON.parse(
						readFileSync(join(REPO_ROOT, dir, "package.json"), "utf8"),
					),
				).success,
		);
		assert.deepEqual(unnamed, []);
	});
});
