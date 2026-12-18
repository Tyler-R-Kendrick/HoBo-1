import { expect, it } from "vitest";
import contract from "../contracts/subject.pact.json" with { type: "json" };
import { npmProvenanceStatement } from "../src/index.js";

for (const { description, request, response } of contract.interactions) {
	it(description, () => {
		const { name, version, tarball } = request.contents.content;
		const statement = npmProvenanceStatement(
			{ name, version, tarball: new TextEncoder().encode(tarball) },
			{
				serverUrl: "https://github.com",
				repository: "example/demo",
				repositoryId: "100",
				repositoryOwnerId: "200",
				workflowRef:
					"example/demo/.github/workflows/release.yml@refs/tags/v1.0.0",
				ref: "refs/tags/v1.0.0",
				sha: "a".repeat(40),
				eventName: "push",
				runId: "42",
				runAttempt: "1",
				runnerEnvironment: "github-hosted",
			},
		);
		expect(statement.subject).toEqual([response[0]?.contents.content]);
	});
}
