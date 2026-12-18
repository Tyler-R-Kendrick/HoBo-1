import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";

const TEAM = "team_real";
const pricing = () => ({
	vcpus: 1,
	memoryMb: 2048,
	cpuMicrosPerVcpuHour: 128000,
	memoryMicrosPerGbHour: 21200,
	creationMicros: 1,
	egressMicrosPerGb: 150000,
	maxEgressBytes: 1000000,
	proxyMicrosPerGb: 150000,
	proxyFixedMicros: 1,
	bootstrapFixedMicros: 1,
	networkHeadroomBytes: 1000,
	proxyVmRequired: true,
	proxyVmVcpus: 1,
	proxyVmMemoryMb: 2048,
	proxyVmExtraMs: 120000,
	proxyVmNetworkBytes: 10000000,
	proxyVmNetworkHeadroomBytes: 1000,
	proxyControlMaxCalls: 100,
	proxyControlCallMicros: 1,
	region: "iad1",
	plan: "hobby",
});

function configuration(nowMs: number): string {
	return JSON.stringify({
		accounts: [
			{
				id: "hobo-labs",
				budgetMicros: 10_000_000,
				maxRuntimeMinutes: 5,
				startupMinutes: 1,
				offers: [
					{
						id: "vercel",
						provider: "vercel",
						backend: "sandbox",
						providerAccountId: TEAM,
						enabled: true,
						runsOn: "sandbox",
						bridgeAcknowledged: true,
						budgetMicros: 10_000_000,
						concurrency: 2,
						sandboxPricing: pricing(),
						observedAt: new Date(nowMs - 60_000).toISOString(),
						validUntil: new Date(nowMs + 7 * 24 * 3_600_000).toISOString(),
						sourceUrl: "https://example.test/sandbox-pricing",
					},
				],
			},
		],
		connections: [
			{
				accountId: "hobo-labs",
				repository: "acme/relay",
				repositoryId: 101,
				installationId: 10,
				runnerGroupId: 1,
				isolatedOnly: true,
				acceptAllMatchingRepositoryJobs: true,
				trustedRepositoryAcknowledged: true,
				publicRepositoryAcknowledged: true,
			},
		],
	});
}

const INVITATION = "invitation-".padEnd(43, "x");

export function relayEntries() {
	const nowMs = Date.now();
	const token = randomBytes(32).toString("base64url");
	const key = (bytes: number) => randomBytes(bytes).toString("base64url");
	return {
		HOBO_CI_PUBLIC_URL: "https://hobo-ci.vercel.app",
		HOBO_CI_SESSION_KEY: key(32),
		HOBO_CI_BOOTSTRAP_ACCOUNT_ID: "hobo-labs",
		HOBO_CI_BOOTSTRAP_TOKEN_SHA256: createHash("sha256")
			.update(INVITATION)
			.digest("hex"),
		HOBO_CI_INVITATION_EXPIRES_AT: String(nowMs + 24 * 3_600_000),
		HOBO_CI_ONBOARDING_CONTROL_TOKEN: token,
		HOBO_CI_CONTROL_TOKENS_JSON: JSON.stringify({
			tokens: [
				{
					accountId: "hobo-labs",
					installationIds: [10],
					tokenSha256: createHash("sha256").update(token).digest("hex"),
					scopes: [
						"policy:read",
						"policy:write",
						"repositories:write",
						"observations:write",
						"operations:write",
					],
				},
			],
		}),
		HOBO_CI_CONFIG_JSON: configuration(nowMs),
		CRON_SECRET: key(32),
		HOBO_CI_GITHUB_APP_ID: "12345",
		HOBO_CI_GITHUB_APP_PRIVATE_KEY: generateKeyPairSync("rsa", {
			modulusLength: 2048,
		})
			.privateKey.export({ type: "pkcs8", format: "pem" })
			.toString(),
		HOBO_CI_WEBHOOK_SECRET: key(32),
		HOBO_CI_GITHUB_APP_CLIENT_ID: "Iv1.relaytest",
		HOBO_CI_GITHUB_APP_CLIENT_SECRET: key(30),
		HOBO_CI_SANDBOX_ENABLED: "1",
		HOBO_CI_SANDBOX_TEAM_ID: TEAM,
		HOBO_CI_SANDBOX_PROJECT_ID: "prj_real",
		HOBO_CI_SANDBOX_ISSUER: "https://oidc.vercel.com/team",
		HOBO_CI_SANDBOX_DOMAINS_JSON: '["github.com"]',
		HOBO_CI_SANDBOX_PLAN: "hobby",
		HOBO_CI_SANDBOX_PROXY_TOKEN_KEY: key(32),
	};
}
