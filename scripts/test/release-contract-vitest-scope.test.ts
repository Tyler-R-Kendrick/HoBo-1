import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("qualifies the real OCI image without running release harness fixtures", () => {
	const workflow = readFileSync(".github/workflows/release-hobo.yml", "utf8");
	expect(workflow).toContain("HOBO_RELEASE_OCI_CONTRACT=live");
	expect(workflow).not.toMatch(/^ {2}(?:relay-)?release-contract:/mu);
	expect(workflow).not.toMatch(/scripts\/test\/release-freight[-.]/u);
	expect(workflow).not.toContain(
		"scripts/test/stage-release-oci-app.deploy-integration.test.ts",
	);
});
