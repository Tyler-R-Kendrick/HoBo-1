import type {
	CiPolicyProvider,
	CiProviderContract,
	Offer,
} from "@hobo/ci-core";
import { shouldAbortIsolatedLease } from "./runner-tiers.js";

const labelPattern = /^[A-Za-z0-9_.-]{1,100}$/;
const providers = new Set([
	"github",
	"blacksmith",
	"depot",
	"warpbuild",
	"kubernetes",
	"hobo-box-worker",
	"local",
	"vercel",
	"azure-devops",
	"dagger",
	"cloudflare",
	"agent37",
]);

const kubernetesName = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const vercelLocations = new Set(["vercel", "local", "remote"]);
const agent37Template = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}@[1-9][0-9]{0,19}$/u;
const agent37Hostname =
	/^(?=.{1,253}$)(?:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}|\*\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}[a-z]{2,63})$/u;
const agent37Sizes = new Set(["2:4", "4:8", "4:16", "4:32", "8:64"]);
const agent37RegistryWildcard = /^\*\.[^.]+\.[a-z]{2}\.[a-z]{2}$/u;

function agent37PoolAllowed(provider: CiPolicyProvider): boolean {
	if (provider.capacity.case !== "pool") return false;
	const pool = provider.capacity.value;
	const size = pool.size;
	const network = pool.network;
	const budget = pool.budget;
	if (!size || !network || !budget) return false;
	return (
		Number.isInteger(pool.minBoxes) &&
		Number.isInteger(pool.maxBoxes) &&
		pool.minBoxes >= 0 &&
		pool.maxBoxes >= pool.minBoxes &&
		pool.maxBoxes > 0 &&
		pool.maxBoxes <= 1000 &&
		["default", "vm", "performance"].includes(pool.type) &&
		agent37Sizes.has(`${size.cpu}:${size.memory}`) &&
		(pool.type !== "default" || (pool.region === "us" && size.cpu !== 8)) &&
		(pool.allowAboveFreeTier || pool.maxBoxes * size.memory <= 32) &&
		Number.isInteger(size.disk) &&
		size.disk >= 1 &&
		size.disk <= 1024 &&
		["us", "eu", "ap-south"].includes(pool.region) &&
		pool.template.length <= 255 &&
		agent37Template.test(pool.template) &&
		Number.isInteger(pool.idleTtlSeconds) &&
		pool.idleTtlSeconds >= 60 &&
		pool.idleTtlSeconds <= 3600 &&
		Number.isInteger(pool.jobTimeoutSeconds) &&
		pool.jobTimeoutSeconds >= 1 &&
		pool.jobTimeoutSeconds <= 19800 &&
		pool.labels.length >= 1 &&
		pool.labels.length <= 16 &&
		new Set(pool.labels).size === pool.labels.length &&
		pool.labels.every(
			(label) => labelPattern.test(label) && label.toLowerCase() !== "hobo",
		) &&
		network.allow.length >= 1 &&
		network.allow.length <= 100 &&
		new Set(network.allow).size === network.allow.length &&
		network.allow.every(
			(entry) =>
				agent37Hostname.test(entry) && !agent37RegistryWildcard.test(entry),
		) &&
		Number.isSafeInteger(budget.limitMicros) &&
		budget.limitMicros >= 0 &&
		budget.period === "month" &&
		Number.isInteger(budget.maxCreatesPerHour) &&
		budget.maxCreatesPerHour >= 1 &&
		budget.maxCreatesPerHour <= 10000
	);
}

function providerKindFieldsAllowed(provider: CiPolicyProvider): boolean {
	const { capacity } = provider;
	if (capacity.case === "pool")
		return (
			provider.kind === "agent37" &&
			provider.location === "" &&
			agent37PoolAllowed(provider)
		);
	if (provider.kind === "agent37") return false;
	if (capacity.case !== undefined && provider.kind !== "kubernetes")
		return false;
	if (capacity.case === "scaleSet") {
		const scaleSet = capacity.value;
		if (
			!kubernetesName.test(scaleSet.name) ||
			!kubernetesName.test(scaleSet.namespace) ||
			!Number.isInteger(scaleSet.maxRunners) ||
			scaleSet.maxRunners < 1 ||
			scaleSet.maxRunners > 1000 ||
			scaleSet.minRunners > scaleSet.maxRunners
		)
			return false;
	}
	if (capacity.case === "engine" && !kubernetesName.test(capacity.value.name))
		return false;
	return provider.kind === "vercel"
		? vercelLocations.has(provider.location ?? "")
		: provider.location === "";
}

function validateOffer(offer: Offer): void {
	if (
		![
			"gh-actions",
			"dagger",
			"cf",
			"sandbox",
			"ado",
			"isolated-container",
		].includes(offer.backend)
	)
		throw new Error("unsupported execution backend");
	if (
		(offer.provider === "azure-devops" && offer.backend !== "ado") ||
		(offer.backend === "ado" && offer.provider !== "azure-devops") ||
		(offer.provider === "dagger" && offer.backend !== "dagger") ||
		(offer.provider === "cloudflare" && offer.backend !== "cf") ||
		(offer.provider === "vercel" && offer.backend !== "sandbox") ||
		(offer.backend === "sandbox" && offer.provider !== "vercel") ||
		(offer.provider === "agent37" && offer.backend !== "gh-actions") ||
		(offer.provider === "hobo-box-worker" &&
			offer.backend !== "isolated-container") ||
		(offer.provider === "kubernetes" &&
			offer.backend !== "isolated-container" &&
			(offer.backend !== "gh-actions" ||
				offer.runsOn === "hobo-isolated-worker")) ||
		(offer.backend === "isolated-container" &&
			offer.provider !== "kubernetes" &&
			offer.provider !== "hobo-box-worker")
	)
		throw new Error("native provider requires its matching execution backend");
	if (
		offer.provider === "local" &&
		(offer.backend !== "gh-actions" ||
			offer.runsOn !== "hobo-local-host" ||
			offer.concurrency !== 1 ||
			offer.freeMinutes !== 0 ||
			offer.priceMicrosPerMinute !== 0)
	)
		throw new Error(
			"local provider requires one zero-price gh-actions workstation on hobo-local-host without free-minute credits",
		);
	if (offer.backend === "isolated-container") {
		if (
			(offer.provider !== "kubernetes" &&
				offer.provider !== "hobo-box-worker") ||
			(offer.provider === "hobo-box-worker" &&
				offer.runsOn !== "hobo-isolated-worker") ||
			(offer.provider === "kubernetes" &&
				(!offer.runsOn || offer.runsOn === "hobo-isolated-worker")) ||
			offer.freeMinutes !== 0 ||
			offer.priceMicrosPerMinute !== 0 ||
			offer.budgetMicros !== 0 ||
			offer.sandboxPricing ||
			offer.sandboxAllowance
		)
			throw new Error(
				"isolated-container requires a zero-price hobo-box-worker or kubernetes offer without sandbox pricing",
			);
	}
}

function isIsolatedCiOffer(offer: Offer | undefined): boolean {
	return (
		!!offer &&
		((offer.provider === "vercel" &&
			offer.backend === "sandbox" &&
			offer.freeMinutes === 0) ||
			((offer.provider === "kubernetes" ||
				offer.provider === "hobo-box-worker") &&
				offer.backend === "isolated-container" &&
				offer.freeMinutes === 0 &&
				offer.priceMicrosPerMinute === 0))
	);
}

function runnerContract(kind: string): CiProviderContract {
	return {
		retireIsolated: kind === "hobo-box-worker",
		settlement: kind === "vercel" ? "native" : "minutes",
		workflowBridge: (offer) => offer.backend === "gh-actions",
		isolated: isIsolatedCiOffer,
		abortIsolated: (offer) => shouldAbortIsolatedLease(kind, offer),
		validateOffer,
		acceptsPolicy(provider) {
			return (
				provider.settings === undefined &&
				!(
					provider.kind === "github" &&
					provider.runsOn.trim().toLowerCase() === "ubuntu-latest"
				) &&
				!(provider.kind === "local" && provider.runsOn !== "hobo-local-host") &&
				providerKindFieldsAllowed(provider)
			);
		},
	};
}

export const githubCiProviders: ReadonlyMap<string, CiProviderContract> =
	new Map([...providers].map((kind) => [kind, runnerContract(kind)]));
