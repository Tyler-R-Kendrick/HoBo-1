export const RELEASE_CANDIDATE_TEST_FILES = [
	"test/cd-proof-sources-release.test.ts",
	"test/vercel-project.test.ts",
	"test/cd-runner-fleet-delivery.test.ts",
] as const;

export const DEVELOPMENT_CEREMONY_TEST_FILES = [
	"test/cd-md-examples.test.ts",
	"test/release-integration-lane.test.ts",
	"test/evals/ceremony-explorer.eval.test.ts",
	"test/evals/ceremony-explorer-expired.eval.test.ts",
	"test/evals/ceremony-explorer-healthy.eval.test.ts",
	"test/evals/ceremony-explorer-unavailable.eval.test.ts",
] as const;

export const RELEASE_INTEGRATION_TEST_FILES = [
	...RELEASE_CANDIDATE_TEST_FILES,
	...DEVELOPMENT_CEREMONY_TEST_FILES,
] as const;
