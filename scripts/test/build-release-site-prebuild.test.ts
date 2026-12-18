import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	RELEASE_SITE_PREBUILD_FILTER,
	releaseSitePrebuildTurboArgs,
} from "../release/build-release-site-prebuild.mts";

describe("release site prebuild turbo args", () => {
	it("builds the workspace dependencies and leaves the site build to Astro", () => {
		expect(releaseSitePrebuildTurboArgs()).toEqual([
			"exec",
			"turbo",
			"run",
			"build",
			`--filter=${RELEASE_SITE_PREBUILD_FILTER}`,
		]);
		expect(RELEASE_SITE_PREBUILD_FILTER).toBe("@hobo/site^...");
	});

	it("preflights browser-runtime wit before turbo (before examples:runtime)", () => {
		const source = readFileSync(
			join(
				import.meta.dirname,
				"..",
				"release/build-release-site-prebuild.mts",
			),
			"utf8",
		);
		expect(source).toMatch(/assertReleasePagesBrowserRuntimeWit/);
		expect(source).toMatch(/HOBO_RELEASE_CHECKOUT_REF/);
	});

	it("never narrows the build to what changed since a base", () => {
		const source = readFileSync(
			join(
				import.meta.dirname,
				"..",
				"release/build-release-site-prebuild.mts",
			),
			"utf8",
		);
		expect(source).not.toMatch(/HOBO_RELEASE_TURBO_BASE|\.\.\.HEAD\]/u);
		const workflow = readFileSync(
			join(import.meta.dirname, "..", "..", ".github/workflows/cd-site.yml"),
			"utf8",
		);
		expect(workflow).toContain('HOBO_RELEASE_TURBO_BASE: ""');
	});

	it("adds the release CLI closure to the same Turbo invocation", () => {
		expect(releaseSitePrebuildTurboArgs(true)).toEqual([
			...releaseSitePrebuildTurboArgs(),
			"--filter=@hobo/cli...",
		]);
	});
});
