export const distributions = [
	{
		workspace: "@hobo/core",
		name: "core",
		entries: {
			".": "@hobo/core",
			"./envelope": "@hobo/core/envelope",
			"./eventstore": "@hobo/core/eventstore",
			"./json": "@hobo/core/json",
			"./json-value": "@hobo/core/json-value",
			"./job": "@hobo/core/job",
			"./sqlite": "@hobo/core/sqlite",
			"./notification": "@hobo/core/notification",
			"./config-sensitivity": "@hobo/core/config-sensitivity",
			"./total-access": "@hobo/core/total-access",
			"./delivery-coverage": "@hobo/core/delivery-coverage",
			"./iac-program": "@hobo/core/iac-program",
			"./provider-mapping": "@hobo/core/provider-mapping",
		},
	},
	{
		workspace: "@hobo/bindles",
		name: "sdk",
		entries: {
			".": "@hobo/bindles",
			"./adapters/hono": "@hobo/bindles-hono",
			"./adapters/react": "@hobo/bindles-react",
			"./adapters/wasp": "@hobo/bindles-wasp",
			"./adapters/convex": "@hobo/bindles-convex",
			"./ai": "@hobo/training-core",
			"./ai/agents": "@hobo/agents-acp",
			"./ai/codegen": "@hobo/codegen",
			"./ai/evals": "@hobo/training-evals",
			"./ai/optimization": "@hobo/training-pipeline",
			"./connectors": "@hobo/bindles/connector",
			"./patterns": "@hobo/patterns",
			"./trails": "@hobo/trails",
			"./testing": "@hobo/testing-core",
			"./wiring": "@hobo/bindles/wiring",
			"./topology": "@hobo/bindles/topology",
			"./runtime": "@hobo/runtime-core",
			"./primitives/camps": "@hobo/camps",
			"./primitives/yards": "@hobo/yards/catalog",
			"./primitives/junctions": "@hobo/junctions",
		},
	},
	{
		workspace: "@hobo/policy",
		name: "engine",
		entries: {
			".": "@hobo/policy",
			"./policy": "@hobo/policy",
			"./policy/cedar": "@hobo/policy-cedar",
			"./policy/opa": "@hobo/policy-opa",
			"./pricing/sync": "@hobo/economics-pricing/sync",
			"./pricing/allocation": "@hobo/economics-pricing/allocation",
			"./pricing": "@hobo/economics-pricing",
			"./calculator": "@hobo/economics-calculator",
			"./contracts": "@hobo/contracts",
			"./matching": "@hobo/economics-dispatcher",
			"./matching/broker": "@hobo/economics-broker",
			"./matching/routing": "@hobo/economics-backend-routing",
		},
	},
	{
		workspace: "@hobo/stations",
		name: "platform-sdk",
		entries: {
			".": "@hobo/stations",
			"./yard": "@hobo/stations/yard",
			"./operators": "@hobo/sdk",
			"./orchestration": "@hobo/yards",
			"./runtimes/local": "@hobo/runtime-local",
			"./runtimes/wasm": "@hobo/runtime-wasm",
			"./runtimes/oci": "@hobo/runtime-oci",
			"./runtimes/kubernetes": "@hobo/cloud-kubernetes",
			"./runtimes/rivet": "@hobo/runtime-rivet",
			"./providers/aws/cryptography-mapper":
				"@hobo/yard-aws/cryptography-mapper",
			"./providers/aws/kv-mapper": "@hobo/yard-aws/kv-mapper",
			"./providers/aws/notification-mapper":
				"@hobo/yard-aws/notification-mapper",
			"./providers/aws/queue-mapper": "@hobo/yard-aws/queue-mapper",
			"./providers/aws/s3-mapper": "@hobo/yard-aws/s3-mapper",
			"./providers/aws/secret-mapper": "@hobo/yard-aws/secret-mapper",
			"./providers/aws/topic-mapper": "@hobo/yard-aws/topic-mapper",
			"./providers/cloudflare/container-mapper":
				"@hobo/yard-cloudflare/container-mapper",
			"./providers/cloudflare/d1-document-mapper":
				"@hobo/yard-cloudflare/d1-document-mapper",
			"./providers/cloudflare/d1-queue-mapper":
				"@hobo/yard-cloudflare/d1-queue-mapper",
			"./providers/cloudflare/d1-topic-bus":
				"@hobo/yard-cloudflare/d1-topic-bus",
			"./providers/cloudflare/kv": "@hobo/yard-cloudflare/kv",
			"./providers/cloudflare/r2": "@hobo/yard-cloudflare/r2",
			"./providers/cloudflare/static-schedule":
				"@hobo/yard-cloudflare/static-schedule",
			"./provisioning/alchemy/existing-connection":
				"@hobo/iac-alchemy/existing-connection",
			"./provisioning/alchemy/hosted-primitive":
				"@hobo/iac-alchemy/hosted-primitive",
			"./provisioning/alchemy/rivet/bindle-messaging-mapper":
				"@hobo/iac-alchemy-rivet/bindle-messaging-mapper",
			"./provisioning/alchemy/rivet/external-environment":
				"@hobo/iac-alchemy-rivet/external-environment",
			"./provisioning/alchemy/rivet/external-pool-mapper":
				"@hobo/iac-alchemy-rivet/external-pool-mapper",
			"./provisioning/alchemy/rivet/http-job-mapper":
				"@hobo/iac-alchemy-rivet/http-job-mapper",
			"./provisioning/alchemy/rivet/http-scheduler-mapper":
				"@hobo/iac-alchemy-rivet/http-scheduler-mapper",
			"./provisioning/alchemy/rivet/job-mapper":
				"@hobo/iac-alchemy-rivet/job-mapper",
			"./provisioning/alchemy/rivet/namespace":
				"@hobo/iac-alchemy-rivet/namespace",
			"./provisioning/alchemy/yard": "@hobo/iac-alchemy/yard",
			"./providers/aws": "@hobo/yard-aws",
			"./providers/cloudflare": "@hobo/yard-cloudflare",
			"./providers/vercel": "@hobo/yard-vercel",
			"./providers/azure": "@hobo/cloud-azure",
			"./providers/gcp": "@hobo/cloud-gcp",
			"./providers/kubernetes": "@hobo/cloud-kubernetes",
			"./providers/local": "@hobo/cloud-local",
			"./provisioning/alchemy/domain/identity":
				"@hobo/iac-alchemy/domain/identity",
			"./provisioning/alchemy/host/identity/sqlite":
				"@hobo/iac-alchemy/host/identity/sqlite",
			"./provisioning/alchemy": "@hobo/iac-alchemy",
			"./provisioning/alchemy/rivet": "@hobo/iac-alchemy-rivet",
			"./provisioning/pulumi": "@hobo/iac-pulumi",
			"./testing": "@hobo/testing-conformance",
			"./testing/providers": "@hobo/testing-conformance/provider-lifecycle",
			"./storage/sqlite/install": "@hobo/data-node-sqlite/install",
			"./provisioning/alchemy/rivet/scheduler-mapper":
				"@hobo/iac-alchemy-rivet/scheduler-mapper",
			"./provisioning/alchemy/rivet/bindle-kv-mapper":
				"@hobo/iac-alchemy-rivet/bindle-kv-mapper",
			"./providers/aws/container": "@hobo/yard-aws/container",
			"./providers/aws/mappers": "@hobo/yard-aws/mappers",
			"./providers/cloudflare/mappers": "@hobo/yard-cloudflare/mappers",
			"./storage/sqlite": "@hobo/data-node-sqlite",
		},
	},
	{
		workspace: "@hobo/cli",
		name: "cli",
		entries: {
			".": "@hobo/cli",
			"./commands": "@hobo/commands",
			"./commands/argv": "@hobo/commands/argv",
		},
	},
	{ workspace: "@hobo/ci", name: "ci", entries: { ".": "@hobo/ci" } },
	{
		workspace: "@hobo/cd",
		name: "cd",
		entries: {
			".": "@hobo/cd",
			"./pipelines": "@hobo/cd-core",
			"./sources": "@hobo/cd-source-adapters",
		},
	},
	{ workspace: "@hobo/relay", name: "relay", entries: { ".": "@hobo/relay" } },
	{ workspace: "@hobo/mcp", name: "mcp", entries: { ".": "@hobo/mcp" } },
] as const;

export type Distribution = (typeof distributions)[number];
export const distributionNames = distributions.map(
	({ workspace }) => workspace,
);
