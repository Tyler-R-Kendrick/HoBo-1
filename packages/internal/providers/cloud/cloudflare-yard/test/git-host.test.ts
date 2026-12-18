import { describe, expect, it } from "vitest";
import { describeAlchemyGitHostSpec, Git } from "../src/git-host.js";

describe("@hobo/yard-cloudflare/git (@alchemy.run/git on R2)", () => {
	it("builds self-hosted @alchemy.run/git host specifications and rejects reserved owners", () => {
		const spec = describeAlchemyGitHostSpec({
			hostName: "hobo-git-core",
			stage: "prod",
			owner: "hobo-labs",
			blobStorage: "r2",
			registry: "durable-object",
		});
		expect(spec.blobStorage).toBe("r2");
		expect(spec.defaultBranch).toBe("main");
		expect(spec.protectedBranches).toEqual(["main"]);
		expect(spec.zeroOid).toBe(Git.ZERO_OID);
		expect(spec.maxPackBytes).toBe(Git.MAX_PACK_BYTES);

		expect(() =>
			describeAlchemyGitHostSpec({
				hostName: "hobo-git-core",
				stage: "prod",
				owner: "api",
				blobStorage: "s3",
			}),
		).toThrow();
	});
});
