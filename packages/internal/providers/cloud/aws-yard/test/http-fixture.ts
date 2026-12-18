export function httpFixture<Source>(source: Source, main: string) {
	return {
		source,
		main,
		authType: "IamAuth" as const,
		maxEnvironments: 2,
		rateLimit: 100,
		sourceFence: {
			sourceDigest: `sha256:${"a".repeat(64)}`,
			environmentDigest: `sha256:${"b".repeat(64)}`,
			proofRef: "host:test",
			verify: () => true,
		},
		verifySource: () => true,
	};
}
