import {
	stepKey as catalogStepKey,
	defineRunnerOrder as defineOrder,
	relayInputs as inputsOf,
	runnerLabelForSize as labelForSize,
	runnerOrderOrDefault as orderOrDefault,
	parseRunnerOrder as parseOrder,
	isProviderLabel as providerLabel,
	runnerProviderOfLabel as providerOfLabel,
	type RunnerProviderEntry,
	type RunnerStepCatalog,
	resolveAutoInputs as resolveInputs,
	relayRouteRequest as routeRequest,
} from "@hobo/ci-core/runner-order";

export const HOSTED_RUNNER_PROVIDERS = [
	"blacksmith",
	"depot",
	"namespace",
	"warpbuild",
	"ubicloud",
	"boat",
	"runs-on",
] as const;
export type HostedRunnerProvider = (typeof HOSTED_RUNNER_PROVIDERS)[number];

export const RUNNER_STEP_KEYS = [
	"fleet",
	"machine",
	"github",
	...HOSTED_RUNNER_PROVIDERS,
] as const;
export type RunnerStepKey = (typeof RUNNER_STEP_KEYS)[number];

const HOSTED: ReadonlySet<string> = new Set(HOSTED_RUNNER_PROVIDERS);

export function runnerStepKey(text: string): RunnerStepKey | undefined {
	return RUNNER_STEP_KEYS.find((key) => key === text);
}

export function isHostedRunnerProvider(
	key: RunnerStepKey,
): key is HostedRunnerProvider {
	return HOSTED.has(key);
}

const OBSERVED_AT = "2026-11-16";

export const RUNNER_PROVIDER_CATALOG: ReadonlyMap<
	HostedRunnerProvider,
	RunnerProviderEntry
> = new Map<HostedRunnerProvider, RunnerProviderEntry>([
	[
		"blacksmith",
		{
			displayName: "Blacksmith",
			labelPrefixes: ["blacksmith-"],
			sizes: [2, 4, 8, 16, 32].map((vcpus) => ({
				vcpus,
				label: `blacksmith-${vcpus}vcpu-ubuntu-2404`,
			})),
			publicRepositories: "yes",
			source: "https://docs.blacksmith.sh/blacksmith-runners/overview",
			observedAt: OBSERVED_AT,
		},
	],
	[
		"depot",
		{
			displayName: "Depot",
			labelPrefixes: ["depot-"],
			sizes: [2, 4, 8, 16, 32, 64].map((vcpus) => ({
				vcpus,
				label:
					vcpus === 2 ? "depot-ubuntu-24.04" : `depot-ubuntu-24.04-${vcpus}`,
			})),
			publicRepositories: "opt-in",
			source: "https://depot.dev/docs/github-actions/runner-types",
			observedAt: OBSERVED_AT,
		},
	],
	[
		"namespace",
		{
			displayName: "Namespace",
			labelPrefixes: ["nscloud-", "namespace-profile-"],
			sizes: [2, 4, 8, 16, 32].map((vcpus) => ({
				vcpus,
				label: `nscloud-ubuntu-24.04-amd64-${vcpus}x${vcpus * 2}`,
			})),
			publicRepositories: "unstated",
			source:
				"https://namespace.so/docs/reference/github-actions/runner-configuration",
			observedAt: OBSERVED_AT,
		},
	],
	[
		"warpbuild",
		{
			displayName: "WarpBuild",
			labelPrefixes: ["warp-"],
			sizes: [2, 4, 8, 16, 32].map((vcpus) => ({
				vcpus,
				label: `warp-ubuntu-2404-x64-${vcpus}x`,
			})),
			publicRepositories: "unstated",
			source: "https://www.warpbuild.com/docs/ci/cloud-runners",
			observedAt: OBSERVED_AT,
		},
	],
	[
		"ubicloud",
		{
			displayName: "Ubicloud",
			labelPrefixes: ["ubicloud-"],
			sizes: [2, 4, 8, 16, 30].map((vcpus) => ({
				vcpus,
				label: `ubicloud-standard-${vcpus}`,
			})),
			publicRepositories: "unstated",
			source: "https://ubicloud.com/docs/about/pricing.md",
			observedAt: OBSERVED_AT,
		},
	],
	[
		"boat",
		{
			displayName: "Boat",
			labelPrefixes: ["boat-"],

			sizes: [{ vcpus: 4, label: "boat" }],
			publicRepositories: "opt-in",
			source: "https://docs.boat.dev/pricing.md",
			observedAt: "2026-11-09",
		},
	],
	[
		"runs-on",
		{
			displayName: "RunsOn",
			labelPrefixes: ["runs-on=", "runs-on/"],
			sizes: [2, 4, 8, 16, 32, 48, 64].map((vcpus) => ({
				vcpus,
				label: `runs-on={run}/runner=${vcpus}cpu-linux-x64`,
			})),
			publicRepositories: "unstated",
			source: "https://runs-on.com/docs/runners/platforms/linux/",
			observedAt: OBSERVED_AT,
		},
	],
]);

export const GITHUB_HOSTED_SIZES: readonly Readonly<{
	vcpus: number;
	label: string;
}>[] = [{ vcpus: 2, label: "ubuntu-24.04" }];

const GITHUB_HOSTED_LABELS: ReadonlySet<string> = new Set([
	"ubuntu-latest",
	"ubuntu-24.04",
	"ubuntu-22.04",
	"ubuntu-24.04-arm",
	"ubuntu-22.04-arm",
	"windows-latest",
	"windows-2025",
	"windows-2022",
	"windows-11-arm",
	"macos-latest",
	"macos-15",
	"macos-15-intel",
	"macos-14",
	"macos-13",
]);

export function isGithubHostedLabel(label: string): boolean {
	return GITHUB_HOSTED_LABELS.has(label.trim().toLowerCase());
}

export const ANY_MACHINE_LABEL = "self-hosted";
export function machineLabels(
	os: "linux" | "macos" | "windows",
	arch: "x64" | "arm64" | "arm",
): readonly string[] {
	const osLabel =
		os === "linux" ? "Linux" : os === "macos" ? "macOS" : "Windows";
	return [ANY_MACHINE_LABEL, osLabel, arch.toUpperCase()];
}

export const githubRunnerCatalog: RunnerStepCatalog = {
	machineLabels: [ANY_MACHINE_LABEL],
	hosted: RUNNER_PROVIDER_CATALOG,
	minutes: {
		key: "github",
		acceptsLabel: isGithubHostedLabel,
		sizes: GITHUB_HOSTED_SIZES,
	},
};

export const defineRunnerOrder = defineOrder.bind(
	undefined,
	githubRunnerCatalog,
);
export const parseRunnerOrder = parseOrder.bind(undefined, githubRunnerCatalog);
export const DEFAULT_RUNNER_ORDER = orderOrDefault(
	githubRunnerCatalog,
	undefined,
);
export function runnerOrderOrDefault(json: string | undefined) {
	return json?.trim() ? parseRunnerOrder(json) : DEFAULT_RUNNER_ORDER;
}
export const stepKey = catalogStepKey.bind(undefined, githubRunnerCatalog);
export const runnerLabelForSize = labelForSize.bind(
	undefined,
	githubRunnerCatalog,
);
export const isProviderLabel = providerLabel.bind(
	undefined,
	githubRunnerCatalog,
);
export const runnerProviderOfLabel = providerOfLabel.bind(
	undefined,
	githubRunnerCatalog,
);
export const relayInputs = inputsOf.bind(undefined, githubRunnerCatalog);
export const relayRouteRequest = routeRequest.bind(
	undefined,
	githubRunnerCatalog,
);
export const resolveAutoInputs = resolveInputs.bind(
	undefined,
	githubRunnerCatalog,
);
export const RELAY_JOB_INPUTS = [...RUNNER_STEP_KEYS, "size", "first"] as const;
