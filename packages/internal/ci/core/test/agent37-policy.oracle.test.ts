import { readFileSync } from "node:fs";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import { parseCiPolicy } from "../src/policy.js";

const fixture = (kind: "valid" | "invalid", name: string) =>
	readFileSync(
		new URL(
			`../../../providers/ci/gh-actions/data-models/fixtures/ci_provider_rules/${kind}/${name}.json`,
			import.meta.url,
		),
		"utf8",
	);
const valid = fixture("valid", "desired-policy-agent37");
const invalidNames = [
	"non-us-default",
	"oversize",
	"network-limit",
	"network-hostname",
	"network-empty",
	"network-duplicate",
	"network-loopback",
	"network-bare-wildcard",
	"network-public-suffix",
	"network-registry-wildcard",
	"memory-ceiling",
];
const patches = [
	["minimum one box", { maxBoxes: 1 }, true],
	["matching min and max", { minBoxes: 4 }, true],
	["min exceeds max", { minBoxes: 5 }, false],
	["zero max", { maxBoxes: 0 }, false],
	["maximum boxes", { maxBoxes: 1000, allowAboveFreeTier: true }, true],
	["too many boxes", { maxBoxes: 1001, allowAboveFreeTier: true }, false],
	["minimum disk", { size: { cpu: 2, memory: 4, disk: 1 } }, true],
	["maximum disk", { size: { cpu: 2, memory: 4, disk: 1024 } }, true],
	["zero disk", { size: { cpu: 2, memory: 4, disk: 0 } }, false],
	["oversize disk", { size: { cpu: 2, memory: 4, disk: 1025 } }, false],
	["minimum idle", { idleTtlSeconds: 60 }, true],
	["maximum idle", { idleTtlSeconds: 3600 }, true],
	["short idle", { idleTtlSeconds: 59 }, false],
	["long idle", { idleTtlSeconds: 3601 }, false],
	["minimum job timeout", { jobTimeoutSeconds: 1 }, true],
	["maximum job timeout", { jobTimeoutSeconds: 19800 }, true],
	["zero job timeout", { jobTimeoutSeconds: 0 }, false],
	["long job timeout", { jobTimeoutSeconds: 19801 }, false],
	["empty labels", { labels: [] }, false],
	[
		"maximum labels",
		{ labels: Array.from({ length: 16 }, (_, i) => `runner-${i}`) },
		true,
	],
	[
		"too many labels",
		{ labels: Array.from({ length: 17 }, (_, i) => `runner-${i}`) },
		false,
	],
	["duplicate labels", { labels: ["hobo-agent37", "hobo-agent37"] }, false],
	["reserved label", { labels: ["hobo"] }, false],
	[
		"maximum network hosts",
		{
			network: {
				allow: Array.from({ length: 100 }, (_, i) => `host-${i}.example.com`),
			},
		},
		true,
	],
	[
		"too many network hosts",
		{
			network: {
				allow: Array.from({ length: 101 }, (_, i) => `host-${i}.example.com`),
			},
		},
		false,
	],
	["unpinned template", { template: "agent37-ubuntu@latest" }, false],
	[
		"zero budget",
		{ budget: { limitMicros: 0, period: "month", maxCreatesPerHour: 1 } },
		true,
	],
	[
		"maximum creation rate",
		{ budget: { limitMicros: 1, period: "month", maxCreatesPerHour: 10000 } },
		true,
	],
	[
		"bad budget period",
		{ budget: { limitMicros: 1, period: "manual", maxCreatesPerHour: 1 } },
		false,
	],
	[
		"zero creation rate",
		{ budget: { limitMicros: 1, period: "month", maxCreatesPerHour: 0 } },
		false,
	],
	[
		"excess creation rate",
		{ budget: { limitMicros: 1, period: "month", maxCreatesPerHour: 10001 } },
		false,
	],
] as const;
const cases = [
	{ name: "valid pool", text: valid, accepted: true },
	...invalidNames.map((name) => ({
		name,
		text: fixture("invalid", `desired-policy-agent37-${name}`),
		accepted: false,
	})),
	...patches.map(([name, patch, accepted]) => {
		const policy = JSON.parse(valid);
		Object.assign(policy.providers[0].pool, patch);
		return { name, text: JSON.stringify(policy), accepted };
	}),
];
const law = "agent37-pool-policy-boundaries";
oracleProperty({
	id: law,
	owns: ["src/policy.ts#parseCiPolicy"],
	law: {
		statement:
			"An Agent37 pool is admitted only within its authored capacity, shape, duration, network and budget bounds; valid inclusive limits remain usable.",
		authority:
			"packages/internal/ci/core/test/policy-provider-shapes.test.ts and data-models/fixtures, Agent37 provider contract",
		limits: "One otherwise valid CI policy with one Agent37 pool.",
	},
	histories: cases,
	label: (h) => h.name,
	model: (h) => h.accepted,
	driver(h, observe) {
		try {
			parseCiPolicy(h.text, oracleProviders);
			observe("accepted", true);
		} catch {
			observe("accepted", false);
		}
	},
	check: (_h, trace, expected) =>
		differs("accepted", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "accept invalid pool",
			law,
			history: { enumerated: 1 },
			corrupt: (trace) => trace.map((entry) => ({ ...entry, value: true })),
		},
	],
});
