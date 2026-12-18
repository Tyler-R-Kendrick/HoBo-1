import assert from "node:assert/strict";
import { describe, it } from "vitest";

import {
	applyScopeToManifest,
	assertNpmScopeMapAllowlist,
	loadNpmScopeMap,
	mapPackageName,
} from "../release/npm-publish-scope.mts";

describe("npm-publish-scope", () => {
	it("maps @hobo/policy to @hobo-labs/engine for publish staging", () => {
		const map = loadNpmScopeMap();
		assert.equal(map.publicScope, "@hobo-labs");
		assert.throws(
			() => mapPackageName("@hobo/economics-pricing", map),
			/no public name/,
		);
		assert.equal(mapPackageName("@hobo/policy", map), "@hobo-labs/engine");
		const staged = applyScopeToManifest(
			{
				name: "@hobo/policy",
				dependencies: {},
			},
			map,
		);
		assert.equal(staged.name, "@hobo-labs/engine");
	});

	it("names the source repository npm checks a provenance bundle against", () => {
		const map = loadNpmScopeMap();
		const staged = applyScopeToManifest({ name: "@hobo/core" }, map);
		assert.deepEqual(staged.repository, {
			type: "git",
			url: "git+https://github.com/Hobo-Labs/HoBo.git",
		});
		assert.throws(
			() =>
				assertNpmScopeMapAllowlist({
					...map,
					repository: "https://example.com/x",
				}),
			/repository must be/,
		);
	});

	it("points dependencies and peers at the matching public version", () => {
		const map = loadNpmScopeMap();
		const staged = applyScopeToManifest(
			{
				name: "@hobo/cli",
				dependencies: { "@hobo/core": "workspace:*", lodash: "^4.0.0" },
				peerDependencies: { "@hobo/policy": "workspace:*" },
			},
			map,
			{ version: "0.0.0-alpha.1" },
		);
		assert.equal(staged.dependencies?.["@hobo-labs/core"], "0.0.0-alpha.1");
		assert.equal(staged.dependencies?.lodash, "^4.0.0");
		assert.equal(
			staged.peerDependencies?.["@hobo-labs/engine"],
			"0.0.0-alpha.1",
		);
	});

	it("rejects unmapped workspace runtime dependencies", () => {
		const map = loadNpmScopeMap();
		for (const section of [
			"dependencies",
			"peerDependencies",
			"optionalDependencies",
		] as const) {
			assert.throws(
				() =>
					applyScopeToManifest(
						{
							name: "@hobo/cli",
							[section]: { "@hobo/private-fixture": "workspace:*" },
						},
						map,
						{ version: "0.0.0-alpha.1" },
					),
				/runtime workspace dependency @hobo\/private-fixture has no public package mapping/,
			);
		}
	});
});
