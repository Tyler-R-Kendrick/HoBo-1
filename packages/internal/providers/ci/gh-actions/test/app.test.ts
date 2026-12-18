import { assertNoBindleProviderSelection } from "@hobo/bindles";
import { describe, expect, it } from "vitest";
import {
	ciD1CacheBindle,
	ciGithubAppBindle,
	ciPostgresCacheBindle,
	ciUpstashBlobCacheBindle,
} from "../src/app.js";

describe("@hobo/ci-gh-actions app bindle", () => {
	it("declares the GitHub App API bindle inside @hobo/ci-gh-actions without provider selection", () => {
		expect(() =>
			assertNoBindleProviderSelection(ciGithubAppBindle),
		).not.toThrow();
		expect(ciGithubAppBindle.name).toBe("hobo-ci-github-app");
		expect(ciGithubAppBindle.resources.app?.kind).toBe("api");
	});
});

it("preserves the deployed relay cache identities", () => {
	expect(ciD1CacheBindle.name).toBe("hobo-ci-d1-cache");
	expect(ciPostgresCacheBindle.name).toBe("hobo-ci-postgres-cache");
	expect(ciUpstashBlobCacheBindle.name).toBe("hobo-ci-upstash-blob-cache");
});
