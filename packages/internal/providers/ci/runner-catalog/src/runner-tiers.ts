import {
	type RunnerTierSelection,
	type RunnerTierState,
	type RunnerVerificationSelection,
	selectRunnerTier as selectTier,
	selectRunnerVerification as selectVerification,
} from "@hobo/ci-core/runner-routing/tiers";

export type {
	RunnerTierState,
	RunnerVerificationSelection,
} from "@hobo/ci-core/runner-routing/tiers";
export const DEFAULT_GITHUB_MACHINE_TYPE = "ubuntu-24.04";

const HOBO_JIT_LABELS = new Set(["hobo", "hobo-trunk"]);

export const LOCAL_HOST_RUNNER_LABEL = "hobo-local-host";

export function isGithubLatestLabel(runsOn: string): boolean {
	return runsOn.trim().toLowerCase() === "ubuntu-latest";
}

export function isOverflowRunnerLabel(labels: readonly string[]): boolean {
	if (labels.length !== 1) return false;
	const label = labels[0]?.trim().toLowerCase() ?? "";
	if (label.length === 0) return false;
	return !HOBO_JIT_LABELS.has(label);
}

export function selectRunnerTier(input: {
	members: readonly RunnerTierState[];
	currentLabels: readonly string[];
	selectedMemberId?: string | undefined;
}): RunnerTierSelection | undefined {
	return selectTier(input);
}

export function selectRunnerVerification(input: {
	members: readonly RunnerTierState[];
	unknownMembers: readonly string[];
	localSignoffEnabled: boolean;
	selectedMemberId?: string | undefined;
}): RunnerVerificationSelection {
	return selectVerification(input);
}

export type Agent37PoolPolicy = Readonly<{
	labels: readonly string[];
	runnerNamePrefix: string;
	maxRunners: number;
}>;

export type Agent37PoolObservation = Readonly<{
	activeRunners: number;
}>;

export type Agent37Capacity = Readonly<{
	runsOn: string;
	runnerNamePrefix: string;
	freeRunners: number;
}>;

export function agent37Capacity(
	pool: Agent37PoolPolicy,
	observation: Agent37PoolObservation,
): Agent37Capacity | undefined {
	const runsOn = pool.labels[0] ?? "";
	if (
		!Number.isSafeInteger(pool.maxRunners) ||
		pool.maxRunners < 1 ||
		pool.maxRunners > 10_000 ||
		pool.labels.length < 1 ||
		pool.labels.length > 16 ||
		pool.labels.some((label) => label.trim().length === 0) ||
		runsOn.length === 0 ||
		pool.runnerNamePrefix.length < 1 ||
		pool.runnerNamePrefix.length > 128 ||
		!Number.isSafeInteger(observation.activeRunners) ||
		observation.activeRunners < 0
	)
		return undefined;
	const freeRunners = pool.maxRunners - observation.activeRunners;
	if (freeRunners < 1) return undefined;
	return { runsOn, runnerNamePrefix: pool.runnerNamePrefix, freeRunners };
}

export function queuedDemandLabels(
	leaseProvider: string,
	offerBackend: string,
	offerRunsOn: string,
	originalLabels: readonly string[],
): string[] {
	const hostedGithub =
		leaseProvider === "github" &&
		offerBackend === "gh-actions" &&
		offerRunsOn.length > 0;
	const arc =
		offerBackend === "gh-actions" &&
		leaseProvider === "kubernetes" &&
		offerRunsOn !== "hobo-isolated-worker";
	if (hostedGithub || arc) return [offerRunsOn];

	const hoboLabel = originalLabels.find((label) =>
		HOBO_JIT_LABELS.has(label.trim().toLowerCase()),
	);
	return [hoboLabel ?? "hobo"];
}

export function shouldAbortIsolatedLease(
	provider: string,
	offer?: { backend: string; runsOn: string },
): boolean {
	if (provider === "vercel" || provider === "hobo-box-worker") return true;
	if (provider !== "kubernetes" || !offer) return false;
	return isIsolatedProvider(provider, offer.backend, offer.runsOn);
}

export function isIsolatedProvider(
	provider: string,
	backend: string,
	runsOn: string,
): boolean {
	if (provider === "hobo-box-worker")
		return (
			backend === "isolated-container" && runsOn === "hobo-isolated-worker"
		);
	return (
		provider === "kubernetes" &&
		backend === "isolated-container" &&
		runsOn.length > 0 &&
		runsOn !== "hobo-isolated-worker"
	);
}
