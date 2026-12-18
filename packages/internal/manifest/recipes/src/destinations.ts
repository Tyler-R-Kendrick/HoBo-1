import {
	type CompileRecipeInput,
	compileRecipe,
	type RecipeCompilation,
	type RecipeCompilationAccepted,
	type RecipeRejection,
} from "./compile.js";
import { compareRankedRecipes, type RankedRecipe } from "./prefer.js";
import type { SolutionRecipe } from "./recipe.js";

type DestinationKind =
	| "dedicated-vm"
	| "existing-host"
	| "managed-service"
	| "edge"
	| "local-preview";

export type Destination = {
	readonly kind: DestinationKind;
	readonly recipe: SolutionRecipe;
};

export type VerifiedDestination = {
	readonly destinationId: string;
	readonly kind: DestinationKind;
	readonly revision: string;
	readonly catalogDigest: string;
	readonly topologyDigest: string;
	readonly observedAtMs: number;
	readonly expiresAtMs: number;
	readonly jurisdictions: ReadonlySet<string>;
	readonly accounts: ReadonlySet<string>;
	readonly capabilities: ReadonlySet<string>;
};

export type CompareDestinationsInput = Omit<CompileRecipeInput, "recipe"> & {
	readonly destinations: ReadonlyMap<string, Destination>;
	readonly verifiedLive: ReadonlyMap<string, VerifiedDestination>;
	readonly workload: {
		readonly kind: "application";
		readonly revision: string;
		readonly singleVm?: boolean;
		readonly requiredHostCapabilities?: ReadonlySet<string>;
	};
	readonly allowedJurisdictions: ReadonlySet<string>;
	readonly maximumAccounts: number;
	readonly privateAccess: boolean;
	readonly allowDataTransfer: boolean;
};

type Refusal = {
	readonly code:
		| RecipeRejection["code"]
		| "PREVIEW_ONLY"
		| "LOCATION_DENIED"
		| "ACCOUNT_LIMIT"
		| "PRIVATE_ACCESS_REQUIRED"
		| "TRANSFER_DENIED";
	readonly action: string;
	readonly detail?: string;
};

function isSingleVm(target: Destination) {
	const { recipe } = target;
	const [server] = recipe.placements;
	return (
		(target.kind === "dedicated-vm" || target.kind === "existing-host") &&
		recipe.yards.length === 1 &&
		recipe.placements.length === 1 &&
		server?.runtimeModel === "vm_iaas" &&
		server.campId !== undefined &&
		(server.primitive === "api" ||
			server.primitive === "service" ||
			server.primitive === "web")
	);
}

function destinationRefusals(
	input: CompareDestinationsInput,
	id: string,
	target: Destination,
	compilation: RecipeCompilationAccepted,
	proof: VerifiedDestination | undefined,
): Refusal[] {
	if (target.kind === "local-preview") {
		return [
			{
				code: "PREVIEW_ONLY",
				action: "Choose a host that stays online when you close this page.",
			},
		];
	}
	const { workload } = input;
	if (workload.singleVm && !isSingleVm(target)) {
		return [
			{
				code: "RUNTIME_UNSUPPORTED",
				action: "Choose a dedicated server or connect one you already own.",
			},
		];
	}
	if (
		!proof ||
		workload.kind !== "application" ||
		!workload.revision.trim() ||
		!Number.isFinite(proof.expiresAtMs) ||
		proof.destinationId !== id ||
		proof.kind !== target.kind ||
		proof.revision !== workload.revision ||
		proof.catalogDigest !== input.catalogDigest ||
		proof.topologyDigest !== compilation.topologyDigest ||
		!(
			proof.observedAtMs <= input.nowMs &&
			input.nowMs < proof.expiresAtMs &&
			input.nowMs - proof.observedAtMs <= input.policy.maximumEvidenceAgeMs
		)
	) {
		return [
			{
				code: "EVIDENCE_STALE",
				action:
					"Verify this app version on this host or choose a recently tested host.",
			},
		];
	}
	const reasons: Refusal[] = [];
	if (
		!proof.jurisdictions.size ||
		[...proof.jurisdictions].some(
			(location) => !input.allowedJurisdictions.has(location),
		)
	) {
		reasons.push({
			code: "LOCATION_DENIED",
			action:
				"Choose a host with all processing and storage in your approved locations.",
		});
	}
	if (!(proof.accounts.size <= input.maximumAccounts)) {
		reasons.push({
			code: "ACCOUNT_LIMIT",
			action: "Choose a host that needs fewer accounts.",
		});
	}
	const capabilities = proof.capabilities;
	const missing = [...(workload.requiredHostCapabilities ?? [])]
		.filter((capability) => !capabilities.has(capability))
		.sort();
	if (missing.length) {
		reasons.push({
			code: "FEATURE_UNSATISFIED",
			detail: missing.join(", "),
			action: "Choose a compatible host or complete the missing host checks.",
		});
	}
	if (input.privateAccess && !capabilities.has("private-access")) {
		reasons.push({
			code: "PRIVATE_ACCESS_REQUIRED",
			action: "Choose a host with owner-only access.",
		});
	}
	if (!input.allowDataTransfer && !capabilities.has("no-data-transfer")) {
		reasons.push({
			code: "TRANSFER_DENIED",
			action: "Choose a location that keeps data in place.",
		});
	}
	const required = input.request.requestedSemantics;
	if (
		required.realtime === "polling" &&
		target.recipe.delivers.realtime === "none"
	) {
		reasons.push({
			code: "FEATURE_UNSATISFIED",
			action: "Choose a host that supports automatic updates.",
		});
	}
	if (
		required.persistence === "persistent" &&
		(target.recipe.delivers.persistence !== "persistent" ||
			!capabilities.has("durable-storage"))
	) {
		reasons.push({
			code: "PERSISTENCE_REQUIRED",
			action: "Choose storage that survives a restart.",
		});
	}
	if (
		required.realtime === "websocket" &&
		(target.recipe.delivers.realtime !== "websocket" ||
			!capabilities.has("websocket"))
	) {
		reasons.push({
			code: "WEBSOCKET_REQUIRED",
			action: "Choose a host that supports live connections.",
		});
	}
	return reasons;
}

export function compareDestinations(input: CompareDestinationsInput) {
	const compiled = new Map<SolutionRecipe, RecipeCompilation>();
	const ranked: (RankedRecipe & { readonly id: string })[] = [];
	const rejected: {
		readonly id: string;
		readonly reasons: readonly Refusal[];
	}[] = [];
	for (const [id, target] of [...input.destinations].sort(([a], [b]) =>
		a < b ? -1 : a > b ? 1 : 0,
	)) {
		const { recipe } = target;
		const result = compiled.get(recipe) ?? compileRecipe({ ...input, recipe });
		compiled.set(recipe, result);
		if (!result.ok) {
			rejected.push({
				id,
				reasons: result.rejections.map(({ code, detail }) => ({
					code,
					detail,
					action: "Choose another setup that meets this app’s requirements.",
				})),
			});
			continue;
		}
		const reasons = destinationRefusals(
			input,
			id,
			target,
			result,
			input.verifiedLive.get(id),
		);
		if (reasons.length) rejected.push({ id, reasons });
		else ranked.push({ id, recipe, compilation: result });
	}
	ranked.sort(compareRankedRecipes);
	return {
		ranked,
		rejected,
		recommendation: ranked[0] ?? null,
		nextAction: ranked.length
			? null
			: "Review the unavailable hosts or connect a compatible host.",
	};
}
