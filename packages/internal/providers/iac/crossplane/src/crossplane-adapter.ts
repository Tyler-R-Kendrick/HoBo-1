import {
	outputsToBindings as backendBindings,
	backendConformance,
	freezeBackendRecord as deepFreeze,
	stableBackendJson as stableJson,
	validateBackendReferences,
} from "@hobo/core/iac-program";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "./json.js";
export const IAC_PROGRAM_API_VERSION = "hobo.iac-program/v1";
export const CROSSPLANE_CLAIM_API_VERSION = "hobo.iac-crossplane/v1";
export const ADAPTER_ID = "@hobo/iac-crossplane";

const OUTPUT_REF =
	/^\$\{resources\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_-]+)\}$/;
const REQUIRED_CRDS = ["CompositeResourceClaim", "Composition"];

export class CrossplaneProgramError extends Error {
	code: string;

	constructor(code, message) {
		super(message);
		this.name = "CrossplaneProgramError";
		this.code = code;
	}
}

export class CrossplaneApplyError extends Error {
	code: string;

	constructor(code, message) {
		super(message);
		this.name = "CrossplaneApplyError";
		this.code = code;
	}
}

export interface CrossplaneComposition {
	readonly name: string;
	readonly labels?: Record<string, string>;
	readonly [key: string]: JsonValue;
}

export interface CrossplaneClaim {
	readonly id: string;
	readonly name: string;
	readonly spec: JsonObject;
	readonly specHash: string;
	readonly status: {
		readonly phase: string;
		readonly outputs: JsonObject;
	};
	readonly appliedOutputs?: JsonObject;
}

export interface CrossplaneResourceOutcome {
	readonly id?: string;
	readonly status?: string;
	readonly outputs?: JsonObject;
}

export interface CrossplaneClaimMutation {
	readonly specPatch?: JsonObject;
	readonly statusPatch?: JsonObject;
	readonly phase?: string;
}

export interface CrossplaneClusterLike {
	hasCrd(name: string): boolean | Promise<boolean>;
	compositions():
		| readonly CrossplaneComposition[]
		| Promise<readonly CrossplaneComposition[]>;
	applyClaim(claim: CrossplaneClaim): void | Promise<void>;
	waitForReady(name: string, pollLimit: number): boolean | Promise<boolean>;
	getClaim(
		name: string,
	):
		| CrossplaneClaim
		| undefined
		| null
		| Promise<CrossplaneClaim | undefined | null>;
	claimNames(): string[] | Promise<string[]>;
	deleteClaim(name: string): void | Promise<void>;
}

export function createFixtureIacProgram(overrides: JsonObject = {}) {
	const base = {
		apiVersion: IAC_PROGRAM_API_VERSION,
		kind: "iac-program",
		provider: "crossplane",
		deploymentId: "hobo-crossplane-fixture",
		stack: "hobo-crossplane-fixture",
		resources: [
			{
				name: "database",
				type: "hobo:database/postgres",
				provider: "kubernetes",
				inputs: {
					compositionSelector: {
						matchLabels: { port: "database", class: "postgres" },
					},
					parameters: { storageGiB: 20 },
				},
				outputs: ["endpoint", "resourceId"],
			},
			{
				name: "cache",
				type: "hobo:cache/redis",
				provider: "kubernetes",
				inputs: {
					compositionSelector: {
						matchLabels: { port: "cache", class: "redis" },
					},
					parameters: { memoryMiB: 256 },
				},
				outputs: ["endpoint", "resourceId"],
			},
		],
		stackOutputs: {
			cacheEndpoint: "${resources.cache.outputs.endpoint}",
			databaseEndpoint: "${resources.database.outputs.endpoint}",
		},
	};

	return deepFreeze({
		...base,
		...structuredClone(overrides),
		resources: structuredClone(overrides.resources ?? base.resources),
		stackOutputs: structuredClone(overrides.stackOutputs ?? base.stackOutputs),
	});
}

export interface CrossplaneAdapterOptions {
	readonly cluster?: CrossplaneClusterLike;
	readonly readyPollLimit?: number;
}

export function createCrossplaneIacAdapter(
	options: CrossplaneAdapterOptions = {},
) {
	const cluster: CrossplaneClusterLike =
		options.cluster ?? createInMemoryCrossplaneCluster();
	const readyPollLimit = options.readyPollLimit ?? 3;

	return deepFreeze({
		id: ADAPTER_ID,
		model: "composite-resource-claim",
		async preview(program) {
			const normalized = validateIacProgram(program);
			return diffFor(normalized, cluster);
		},
		async apply(program) {
			const normalized = validateIacProgram(program);
			await ensureRequiredCrds(cluster);

			for (const resource of normalized.resources) {
				await selectComposition(cluster, resource);
			}

			const applied = {};
			for (const resource of normalized.resources) {
				const claim = claimFor(
					resource,
					await selectComposition(cluster, resource),
				);
				await cluster.applyClaim(claim);
				const ready = await cluster.waitForReady(resource.name, readyPollLimit);
				if (!ready) {
					throw new CrossplaneApplyError(
						"ready-timeout",
						`${resource.name} did not reach Ready after ${readyPollLimit} polls`,
					);
				}
				applied[resource.name] = outputsForClaim(
					await cluster.getClaim(resource.name),
					resource,
				);
			}

			const stackOutputs = resolveStackOutputs(
				normalized.stackOutputs ?? {},
				applied,
			);
			return deepFreeze({
				kind: "outputs",
				provider: "crossplane",
				model: "composite-resource-claim",
				resources: applied,
				stackOutputs,
				bindings: outputsToBindings({ resources: applied, stackOutputs }),
			});
		},
		async refresh(program) {
			const normalized = validateIacProgram(program);
			const resources = [];
			const desiredNames = new Set(
				normalized.resources.map((resource) => resource.name),
			);

			for (const resource of normalized.resources) {
				const claim = await cluster.getClaim(resource.name);
				if (!claim) {
					resources.push({ name: resource.name, reason: "claim-missing" });
					continue;
				}
				const expected = claimFor(
					resource,
					await selectComposition(cluster, resource),
				);
				if (claim.specHash !== stableJson(expected.spec)) {
					resources.push({ name: resource.name, reason: "spec-drift" });
				}
				if (claim.status.phase !== "Ready") {
					resources.push({ name: resource.name, reason: "not-ready" });
				}
				if (claim.appliedOutputs) {
					for (const outputName of resource.outputs ?? []) {
						if (
							claim.status.outputs?.[outputName] !==
							claim.appliedOutputs[outputName]
						) {
							resources.push({
								name: resource.name,
								reason: "status-output-drift",
								output: outputName,
							});
						}
					}
				}
			}

			for (const claimName of await cluster.claimNames()) {
				if (!desiredNames.has(claimName)) {
					resources.push({ name: claimName, reason: "extra-claim" });
				}
			}

			return deepFreeze({
				kind: "drift-report",
				provider: "crossplane",
				model: "composite-resource-claim",
				drifted: resources.length > 0,
				resources,
			});
		},
		async destroy(program) {
			const normalized = validateIacProgram(program);
			const resources = {};
			for (const resource of [...normalized.resources].reverse()) {
				const existing = await cluster.getClaim(resource.name);
				resources[resource.name] = {
					id: existing?.id ?? claimId(resource.name),
					status: "destroyed",
					outputs: {},
				};
				await cluster.deleteClaim(resource.name);
			}

			return deepFreeze({
				kind: "outputs",
				provider: "crossplane",
				model: "composite-resource-claim",
				resources,
				stackOutputs: {},
				bindings: {},
			});
		},
	});
}

export interface InMemoryCrossplaneClusterOptions {
	readonly installedCrds?: readonly string[];
	readonly compositions?: readonly CrossplaneComposition[];
	readonly stuckClaims?: readonly string[];
}

export function createInMemoryCrossplaneCluster(
	options: InMemoryCrossplaneClusterOptions = {},
) {
	const installedCrds = new Set(options.installedCrds ?? REQUIRED_CRDS);
	const compositions = structuredClone(
		options.compositions ?? [
			{ name: "postgres", labels: { port: "database", class: "postgres" } },
			{ name: "redis", labels: { port: "cache", class: "redis" } },
		],
	);
	const stuckClaims = new Set(options.stuckClaims ?? []);
	const claims = new Map();

	return {
		hasCrd(name) {
			return installedCrds.has(name);
		},
		compositions() {
			return structuredClone(compositions);
		},
		applyClaim(claim) {
			const stored = structuredClone(claim);
			if (stuckClaims.has(claim.name)) {
				stored.status.phase = "Pending";
				stored.status.outputs = {};
			}
			stored.appliedOutputs = structuredClone(stored.status.outputs ?? {});
			claims.set(claim.name, stored);
			return getClaim(claim.name);
		},
		waitForReady(name, pollLimit) {
			const claim = claims.get(name);
			for (let attempt = 0; attempt < pollLimit; attempt += 1) {
				if (claim?.status.phase === "Ready") return true;
			}
			return false;
		},
		getClaim,
		claimNames() {
			return [...claims.keys()].sort();
		},
		deleteClaim(name) {
			claims.delete(name);
		},
		mutateClaim(name, mutation: CrossplaneClaimMutation = {}) {
			const claim = claims.get(name);
			if (!claim) {
				throw new CrossplaneProgramError(
					"claim-not-found",
					`claim ${name} does not exist`,
				);
			}

			if (mutation.specPatch) {
				claim.spec = deepMerge(claim.spec, mutation.specPatch);
				claim.specHash = stableJson(claim.spec);
			}
			if (mutation.statusPatch) {
				claim.status.outputs = {
					...claim.status.outputs,
					...structuredClone(mutation.statusPatch),
				};
			}
			return getClaim(name);
		},
	};

	function getClaim(name) {
		const claim = claims.get(name);
		return claim ? deepFreeze(structuredClone(claim)) : undefined;
	}
}

export function outputsToBindings(outputs) {
	return backendBindings(outputs);
}

export const runIacBackendConformance = backendConformance(
	"crossplane",
	CrossplaneApplyError,
);

export function validateIacProgram(program) {
	if (!program || !isJsonObject(program)) {
		throw new CrossplaneProgramError(
			"invalid-program",
			"IacProgram must be an object",
		);
	}
	if (program.apiVersion !== IAC_PROGRAM_API_VERSION) {
		throw new CrossplaneProgramError(
			"invalid-api-version",
			`IacProgram apiVersion must be ${IAC_PROGRAM_API_VERSION}`,
		);
	}
	if (program.kind !== "iac-program") {
		throw new CrossplaneProgramError(
			"invalid-kind",
			"IacProgram kind must be iac-program",
		);
	}
	if (program.provider !== "crossplane") {
		throw new CrossplaneProgramError(
			"invalid-provider",
			"IacProgram provider must be crossplane",
		);
	}
	if (!Array.isArray(program.resources) || program.resources.length === 0) {
		throw new CrossplaneProgramError(
			"empty-program",
			"IacProgram must include resources",
		);
	}

	const resources = new Map();
	for (const resource of program.resources) {
		if (!resource?.name) {
			throw new CrossplaneProgramError(
				"invalid-resource",
				"resource name is required",
			);
		}
		if (resources.has(resource.name)) {
			throw new CrossplaneProgramError(
				"duplicate-resource",
				`IacProgram includes duplicate resource ${resource.name}`,
			);
		}
		resources.set(resource.name, resource);
		if (!resource.inputs?.compositionSelector?.matchLabels) {
			throw new CrossplaneProgramError(
				"missing-composition-selector",
				`${resource.name} must include inputs.compositionSelector.matchLabels`,
			);
		}
	}

	validateBackendReferences(program, resources, CrossplaneProgramError);
	return deepFreeze(structuredClone(program));
}

async function ensureRequiredCrds(cluster: CrossplaneClusterLike) {
	for (const crd of REQUIRED_CRDS) {
		if (!(await cluster.hasCrd(crd))) {
			throw new CrossplaneProgramError(
				"crd-missing",
				`missing required Crossplane CRD ${crd}`,
			);
		}
	}
}

async function selectComposition(cluster: CrossplaneClusterLike, resource) {
	const selector = resource.inputs.compositionSelector.matchLabels;
	const matches = (await cluster.compositions()).filter((composition) =>
		Object.entries(selector).every(
			([key, value]) => composition.labels?.[key] === value,
		),
	);

	if (matches.length === 0) {
		throw new CrossplaneProgramError(
			"composition-not-found",
			`${resource.name} selector matched no Crossplane Composition`,
		);
	}
	if (matches.length > 1) {
		throw new CrossplaneProgramError(
			"composition-ambiguous",
			`${resource.name} selector matched multiple Crossplane Compositions: ${matches
				.map((match) => match.name)
				.sort()
				.join(", ")}`,
		);
	}

	return matches[0];
}

async function diffFor(program, cluster: CrossplaneClusterLike) {
	const desired = new Set(program.resources.map((resource) => resource.name));
	const changes = [];

	for (const resource of program.resources) {
		const expected = claimFor(
			resource,
			await selectComposition(cluster, resource),
		);
		const claim = await cluster.getClaim(resource.name);
		if (!claim) {
			changes.push({
				op: "create",
				resource: resource.name,
				reason: "claim-missing",
			});
			continue;
		}

		if (claim.specHash !== stableJson(expected.spec)) {
			changes.push({
				op: "update",
				resource: resource.name,
				reason: "spec-drift",
			});
		}
	}

	for (const claimName of await cluster.claimNames()) {
		if (!desired.has(claimName)) {
			changes.push({
				op: "delete",
				resource: claimName,
				reason: "extra-claim",
			});
		}
	}

	return deepFreeze({
		kind: "diff",
		provider: "crossplane",
		model: "composite-resource-claim",
		dirty: changes.length > 0,
		changes,
	});
}

export function claimFor(resource, composition) {
	const status = fixtureStatusFor(resource);
	const spec = {
		apiVersion: CROSSPLANE_CLAIM_API_VERSION,
		kind: "CompositeResourceClaim",
		compositionRef: composition.name,
		parameters: structuredClone(resource.inputs.parameters ?? {}),
		resourceType: resource.type,
	};

	return {
		id: claimId(resource.name),
		name: resource.name,
		spec,
		specHash: stableJson(spec),
		status,
	};
}

function fixtureStatusFor(resource) {
	const serviceName =
		resource.name === "database"
			? "postgres"
			: resource.name === "cache"
				? "redis"
				: resource.name;
	return {
		phase: "Ready",
		outputs: {
			endpoint: `${serviceName}.${resource.name}.svc.cluster.local`,
			resourceId: `managed/${resource.name}`,
		},
	};
}

function outputsForClaim(claim, resource) {
	const outputs = {};
	for (const output of resource.outputs ?? []) {
		outputs[output] = claim.status.outputs[output];
	}

	return {
		id: claim.id,
		status: claim.status.phase === "Ready" ? "provisioned" : "pending",
		outputs,
	};
}

function resolveStackOutputs(stackOutputs, resources) {
	return Object.fromEntries(
		Object.entries(stackOutputs).map(([key, value]) => [
			key,
			resolveValue(value, resources),
		]),
	);
}

function resolveValue(value, resources) {
	const match = isJsonString(value) ? OUTPUT_REF.exec(value) : undefined;
	if (!match) return structuredClone(value);

	const [, resourceName, outputName] = match;
	return resources[resourceName].outputs[outputName];
}

function claimId(name) {
	return `crossplane:claim:${name}`;
}

function deepMerge(left, right) {
	const merged = structuredClone(left);
	for (const [key, value] of Object.entries(right)) {
		if (isPlainObject(value) && isPlainObject(merged[key])) {
			merged[key] = deepMerge(merged[key], value);
		} else {
			merged[key] = structuredClone(value);
		}
	}
	return merged;
}

function isPlainObject(value) {
	return Boolean(value && isJsonObject(value) && !Array.isArray(value));
}
