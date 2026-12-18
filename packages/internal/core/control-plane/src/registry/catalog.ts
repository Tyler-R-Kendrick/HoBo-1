import { createHash } from "node:crypto";
import {
	type EventInput,
	type EventStore,
	isUnavailablePricingUnit,
	type JsonObject,
	type JsonValue,
	stableDigest,
} from "@hobo/core";
import { isJsonNumber, isJsonObject, isJsonString } from "@hobo/core/json";
import {
	featureMatcher,
	isProviderImplementationId,
} from "@hobo/core/provider-mapping";
import { defineProjection, type Projection } from "@hobo/data-cqrs";
import {
	CLOUD_EVENTS,
	providerApproved,
	providerRegistered,
} from "../events.js";
import type { CapabilityVerdict } from "../plan-types.js";
import { collectStream } from "../store/index.js";
import type { ResourceDefinitionSemantics } from "./resource-definition.js";

export interface RegistrableCapability {
	port: string;
	readonly mappingId?: string;
	satisfies: ((req: { port: string; features?: string[] }) => {
		kind: string;
		missing?: string[];
	}) & {
		acceptsFeatureReplay?: (
			port: string,
			features: readonly string[],
		) => boolean;
	};
	estimateCost(req: { port: string }): {
		marginalPrice: string;
		sku: string;
		unit: string;
		pricingStatus?: "unknown" | "estimate" | "verified-zero";
	};
}

export interface RegistrableProvider {
	readonly implementationId?: string;
	id: string;
	regions: string[];
	capabilities: RegistrableCapability[];
	capabilityManifest(): {
		providerId: string;
		published: Record<string, string>;
		capabilities: JsonObject;
		cost: JsonObject;
	};
}

const _coreCloudProviderIsRegistrable = (
	provider: import("@hobo/core").CloudProvider,
): RegistrableProvider => provider;
void _coreCloudProviderIsRegistrable;

export interface ResourceDefinition {
	readonly providerManifestDigest?: string;
	readonly mappingId?: string;
	readonly implementationId?: string;
	id: string;

	readonly semantics?: ResourceDefinitionSemantics;
	productId?: string;
	providerId: string;
	port: string;
	features: string[];
	regions: string[];
	specificity: number;
	priority: number;
	cost: {
		sku: string;
		unit: string;
		marginalPrice: string;
		pricingStatus?: "unknown" | "estimate" | "verified-zero";
	};
	satisfies(req: { port: string; features?: string[] }): CapabilityVerdict;
}

export interface HeldProvider {
	providerId: string;
	ports: string[];
}

export interface PlannerRegistry {
	catalogHash: string;
	definitions(): ResourceDefinition[];
	providers(): string[];
	refresh?(): Promise<void>;
	held?(): HeldProvider[];
}

function normalizeVerdict(raw: {
	kind: string;
	missing?: string[];
}): CapabilityVerdict {
	if (raw.kind === "full") return { kind: "full" };
	if (raw.kind === "partial")
		return { kind: "partial", missing: raw.missing ?? [] };
	return { kind: "none" };
}

function parsePricingStatus(
	value: JsonValue | undefined,
): ResourceDefinition["cost"]["pricingStatus"] {
	if (value === undefined) return undefined;
	if (value === "unknown" || value === "estimate" || value === "verified-zero")
		return value;
	return "unknown";
}

function catalogHashOf(definitions: ResourceDefinition[]): string {
	const summary = definitions
		.map((d) => ({
			id: d.id,
			mappingId: d.mappingId,
			implementationId: d.implementationId,
			providerManifestDigest: d.providerManifestDigest,
			productId: d.productId,
			providerId: d.providerId,
			port: d.port,
			features: [...d.features].sort(),
			regions: [...d.regions].sort(),
			specificity: d.specificity,
			priority: d.priority,
			sku: d.cost.sku,
			unit: d.cost.unit,
			marginalPrice: d.cost.marginalPrice,
			pricingStatus: d.cost.pricingStatus,
		}))
		.sort((a, b) => a.id.localeCompare(b.id));
	const digest = createHash("sha256")
		.update(JSON.stringify(summary))
		.digest("hex");
	return `sha256:${digest}`;
}

function normalizedPricingStatus(
	sku: string,
	unit: string,
	price: string,
	status: JsonValue | undefined,
): ResourceDefinition["cost"]["pricingStatus"] {
	if (!sku.trim() || isUnavailablePricingUnit(unit) || !price.trim())
		return "unknown";
	return parsePricingStatus(status) ?? "estimate";
}

export function definitionsFor(
	provider: RegistrableProvider,
): ResourceDefinition[] {
	return snapshotDefinitions(provider, provider.capabilityManifest());
}
function snapshotDefinitions(
	provider: RegistrableProvider,
	manifest: ReturnType<RegistrableProvider["capabilityManifest"]>,
): ResourceDefinition[] {
	const digest = provider.implementationId
		? stableDigest(manifest.published)
		: undefined;
	const capsArray =
		(manifest.capabilities as { capabilities?: Array<JsonObject> })
			.capabilities ?? [];
	const costFacts =
		(manifest.cost as { facts?: Array<JsonObject> }).facts ?? [];

	return provider.capabilities.map((capability) => {
		const manifestEntry = capsArray.find(
			(entry) => entry.port === capability.port,
		);
		const matchingCosts = costFacts.filter(
			(fact) => fact.port === capability.port,
		);
		if (matchingCosts.length > 1)
			throw new Error(
				`registry: ${provider.id}:${capability.port} has multiple price facts; select one complete price per capability`,
			);
		const source =
			matchingCosts[0] ?? capability.estimateCost({ port: capability.port });
		const features = Array.isArray(manifestEntry?.features)
			? manifestEntry.features.filter(isJsonString)
			: [];
		const regions = Array.isArray(manifestEntry?.regions)
			? manifestEntry.regions.filter(isJsonString)
			: [...provider.regions];

		const { marginalPrice, sku, unit } = source;
		const safeSku = isJsonString(sku) ? sku : "";
		const safeUnit = isJsonString(unit) ? unit : "unknown";
		const safePrice = isJsonString(marginalPrice) ? marginalPrice : "";
		const providerStatus = parsePricingStatus(manifest.cost.pricingStatus);
		const status =
			source.pricingStatus !== undefined
				? source.pricingStatus
				: providerStatus === "verified-zero"
					? undefined
					: providerStatus;
		return {
			id: `${provider.id}:${capability.port}`,
			...(capability.mappingId
				? { mappingId: capability.mappingId }
				: undefined),
			...(provider.implementationId && digest
				? {
						implementationId: provider.implementationId,
						providerManifestDigest: digest,
					}
				: undefined),
			...(isJsonString(manifestEntry?.productId) &&
			manifestEntry.productId.length > 0
				? { productId: manifestEntry.productId }
				: undefined),
			providerId: provider.id,
			port: capability.port,
			features,
			regions,
			specificity: 10,
			priority: 0,
			cost: {
				sku: safeSku,
				unit: safeUnit,
				marginalPrice: safePrice,
				pricingStatus: normalizedPricingStatus(
					safeSku,
					safeUnit,
					safePrice,
					status,
				),
			},
			satisfies: (req) => normalizeVerdict(capability.satisfies(req)),
		};
	});
}

export function createRegistryFromProviders(
	providers: RegistrableProvider[],
): PlannerRegistry {
	const definitions = providers.flatMap(definitionsFor);
	const hash = catalogHashOf(definitions);
	const providerIds = [...new Set(providers.map((p) => p.id))];
	return {
		catalogHash: hash,
		definitions: () => definitions.map((d) => ({ ...d })),
		providers: () => [...providerIds],
	};
}

function definitionRecord(d: ResourceDefinition): JsonObject {
	return {
		id: d.id,
		...(d.mappingId ? { mappingId: d.mappingId } : undefined),
		...(d.providerManifestDigest
			? { providerManifestDigest: d.providerManifestDigest }
			: undefined),
		...(d.implementationId
			? { implementationId: d.implementationId }
			: undefined),
		...(d.productId ? { productId: d.productId } : undefined),
		providerId: d.providerId,
		port: d.port,
		features: d.features,
		regions: d.regions,
		specificity: d.specificity,
		priority: d.priority,
		cost: d.cost,
	};
}

export function registerProviderFact(provider: RegistrableProvider) {
	const ports = new Set<string>();
	const manifest = provider.capabilityManifest();
	const definitions = snapshotDefinitions(provider, manifest).map(
		(definition, index) => {
			if (ports.has(definition.port))
				throw new Error(`Duplicate provider port ${definition.port}`);
			ports.add(definition.port);
			if (provider.implementationId !== undefined) {
				if (
					!isJsonString(provider.implementationId) ||
					!isProviderImplementationId(provider.implementationId)
				)
					throw new Error("Expected a versioned provider implementation ID");
			} else if (
				!provider.capabilities[index]?.satisfies.acceptsFeatureReplay?.(
					definition.port,
					definition.features,
				)
			) {
				throw new Error(
					`Cannot replay ${definition.id}. Use featureMatcher or supply a versioned implementationId`,
				);
			}
			return definitionRecord(definition);
		},
	);
	const indexDoc =
		manifest.published["/.well-known/capability-manifest/index.json"] ?? "";
	const manifestIndexDigest = `sha256:${createHash("sha256").update(indexDoc).digest("hex")}`;
	return providerRegistered({
		providerId: provider.id,
		definitions,
		manifestIndexDigest,
	});
}

export function approveProviderFact(providerId: string, approvedBy?: string) {
	return providerApproved(
		approvedBy !== undefined ? { providerId, approvedBy } : { providerId },
	);
}

function unavailableMatcher(): CapabilityVerdict {
	return { kind: "none" };
}

function replayMatcher(
	definition: ResourceDefinition,
	implementations: readonly RegistrableProvider[],
) {
	const candidates = implementations.filter(
		(item) =>
			item.id === definition.providerId &&
			item.implementationId === definition.implementationId,
	);
	const [candidate] = candidates;
	if (!candidate || candidates.length !== 1) return undefined;
	const matches = definitionsFor(candidate).filter(
		(item) => item.port === definition.port,
	);
	const [live] = matches;
	if (
		!live ||
		matches.length !== 1 ||
		catalogHashOf([live]) !== catalogHashOf([definition])
	)
		return undefined;
	return live.satisfies;
}

export function parseRegisteredDefinitions<T>(
	data: T,
	implementations: readonly RegistrableProvider[] = [],
): ResourceDefinition[] {
	if (data === null || !isJsonObject(data)) return [];
	const body = data;
	if (!isJsonString(body.providerId) || body.providerId.length === 0) return [];
	if (!Array.isArray(body.definitions)) return [];

	const parsed: ResourceDefinition[] = [];
	for (const raw of body.definitions) {
		if (raw === null || !isJsonObject(raw)) continue;
		const rec = raw;
		if (!isJsonString(rec.port) || rec.port.length === 0) continue;
		const features = Array.isArray(rec.features)
			? rec.features.filter((f): f is string => isJsonString(f))
			: [];
		const regions = Array.isArray(rec.regions)
			? rec.regions.filter((r): r is string => isJsonString(r))
			: [];
		const cost = isJsonObject(rec.cost) ? rec.cost : {};
		const sku = isJsonString(cost.sku)
			? cost.sku
			: `${body.providerId}-${rec.port}`;
		const unit = isJsonString(cost.unit) ? cost.unit : "unknown";
		const price = isJsonString(cost.marginalPrice) ? cost.marginalPrice : "";

		if (
			rec.implementationId !== undefined &&
			(!isJsonString(rec.implementationId) ||
				!isProviderImplementationId(rec.implementationId))
		)
			throw new Error("Invalid provider implementation ID");
		const definition: ResourceDefinition = {
			...(isJsonString(rec.mappingId)
				? { mappingId: rec.mappingId }
				: undefined),
			...(isJsonString(rec.implementationId) &&
			isJsonString(rec.providerManifestDigest)
				? { providerManifestDigest: rec.providerManifestDigest }
				: undefined),
			...(isJsonString(rec.implementationId)
				? { implementationId: rec.implementationId }
				: undefined),
			...(isJsonString(rec.productId) && rec.productId.length > 0
				? { productId: rec.productId }
				: undefined),
			id:
				isJsonString(rec.id) && rec.id.length > 0
					? rec.id
					: `${body.providerId}:${rec.port}`,
			providerId: body.providerId,
			port: rec.port,
			features,
			regions,
			specificity: isJsonNumber(rec.specificity) ? rec.specificity : 10,
			priority: isJsonNumber(rec.priority) ? rec.priority : 0,
			cost: {
				sku,
				unit,
				marginalPrice: price,
				pricingStatus: normalizedPricingStatus(
					isJsonString(cost.sku) ? sku : "",
					unit,
					price,
					cost.pricingStatus,
				),
			},
			satisfies: featureMatcher({ port: rec.port, features }),
		};
		if (definition.implementationId)
			definition.satisfies =
				replayMatcher(definition, implementations) ?? unavailableMatcher;
		parsed.push(definition);
	}
	return parsed;
}

function compatibleRevision(
	previous: ResourceDefinition,
	next: ResourceDefinition,
): boolean {
	return (
		previous.port === next.port &&
		previous.implementationId === next.implementationId &&
		(previous.mappingId === undefined ||
			previous.mappingId === next.mappingId) &&
		previous.features.every((feature) => next.features.includes(feature)) &&
		previous.regions.every((region) => next.regions.includes(region))
	);
}

export function resourceDefinitionRevisionFacts(
	registration: EventInput,
	previous: readonly ResourceDefinition[],
) {
	const definitions = parseRegisteredDefinitions(registration.data);
	const prior = new Map(
		previous.map((definition) => [definition.id, definition]),
	);
	const nextIds = new Set(definitions.map((definition) => definition.id));
	const incompatible = previous
		.filter((definition) => !nextIds.has(definition.id))
		.map((definition) => definition.id);
	const facts: EventInput[] = [];
	for (const definition of definitions) {
		const old = prior.get(definition.id);
		const previousHash = old && catalogHashOf([old]);
		if (previousHash === catalogHashOf([definition])) continue;
		if (old && !compatibleRevision(old, definition)) {
			incompatible.push(definition.id);
			continue;
		}
		const data = {
			providerId: definition.providerId,
			definition: definitionRecord(definition),
		};
		facts.push({
			type: old
				? CLOUD_EVENTS.ResourceDefinitionUpdated
				: CLOUD_EVENTS.ResourceDefinitionRegistered,
			data: previousHash === undefined ? data : { ...data, previousHash },
		});
	}
	return { facts, incompatible };
}

function applyDefinitionRevision(
	installed: Map<string, ResourceDefinition[]>,
	event: { type: string; data?: unknown },
	implementations: readonly RegistrableProvider[],
): void {
	const data = event.data;
	if (
		!isJsonObject(data) ||
		!isJsonObject(data.definition) ||
		!isJsonString(data.definition.id)
	)
		return;
	const [next] = parseRegisteredDefinitions(
		{
			providerId: data.providerId,
			definitions: [data.definition],
		},
		implementations,
	);
	if (!next) return;
	const definitions = installed.get(next.providerId) ?? [];
	const current = definitions.find((definition) => definition.id === next.id);
	if (event.type === CLOUD_EVENTS.ResourceDefinitionRegistered) {
		if (!current) installed.set(next.providerId, [...definitions, next]);
	} else if (
		current &&
		data.previousHash === catalogHashOf([current]) &&
		compatibleRevision(current, next)
	) {
		installed.set(
			next.providerId,
			definitions.map((definition) =>
				definition.id === next.id ? next : definition,
			),
		);
	}
}

export interface RegistryStreamFold {
	installed: Map<string, ResourceDefinition[]>;
	approved: Set<string>;
}

export function foldRegistryStream(
	events: Iterable<{ type: string; data?: unknown }>,
	implementations: readonly RegistrableProvider[] = [],
): RegistryStreamFold {
	const installed = new Map<string, ResourceDefinition[]>();
	const approved = new Set<string>();
	for (const event of events) {
		if (event.type === CLOUD_EVENTS.ProviderRegistered) {
			const defs = parseRegisteredDefinitions(event.data, implementations);
			const providerId = defs[0]?.providerId;
			if (providerId !== undefined) installed.set(providerId, defs);
		} else if (
			event.type === CLOUD_EVENTS.ResourceDefinitionRegistered ||
			event.type === CLOUD_EVENTS.ResourceDefinitionUpdated
		) {
			applyDefinitionRevision(installed, event, implementations);
		} else if (event.type === CLOUD_EVENTS.ProviderApproved) {
			const providerId = (event.data as { providerId?: unknown } | undefined)
				?.providerId;
			if (isJsonString(providerId) && providerId.length > 0)
				approved.add(providerId);
		}
	}
	return { installed, approved };
}

export interface EventBackedRegistryDeps {
	store: Pick<EventStore, "read">;
	streamId: string;
	base?: PlannerRegistry;
	implementations?: readonly RegistrableProvider[];
}

export function createEventBackedRegistry(
	deps: EventBackedRegistryDeps,
): PlannerRegistry & {
	refresh(): Promise<void>;
	held(): HeldProvider[];
} {
	let installedDefs: ResourceDefinition[] = [];
	let heldRows: HeldProvider[] = [];

	function combined(): ResourceDefinition[] {
		const baseDefs = deps.base?.definitions() ?? [];
		const baseProviders = new Set(baseDefs.map((d) => d.providerId));
		return [
			...baseDefs,
			...installedDefs.filter((d) => !baseProviders.has(d.providerId)),
		];
	}

	return {
		get catalogHash(): string {
			return catalogHashOf(combined());
		},
		definitions: () => combined().map((d) => ({ ...d })),
		providers: () => [...new Set(combined().map((d) => d.providerId))],
		async refresh(): Promise<void> {
			const events = await collectStream(deps.store, deps.streamId);
			const fold = foldRegistryStream(events, deps.implementations);
			for (const [id, definitions] of fold.installed) {
				if (
					definitions.some(
						(definition) => definition.satisfies === unavailableMatcher,
					)
				)
					fold.approved.delete(id);
			}
			installedDefs = [...fold.installed.entries()]
				.filter(([providerId]) => fold.approved.has(providerId))
				.flatMap(([, defs]) => defs);
			heldRows = [...fold.installed.entries()]
				.filter(([providerId]) => !fold.approved.has(providerId))
				.map(([providerId, defs]) => ({
					providerId,
					ports: [...new Set(defs.map((d) => d.port))].sort(),
				}))
				.sort((a, b) => a.providerId.localeCompare(b.providerId));
		},
		held: () => heldRows.map((row) => ({ ...row, ports: [...row.ports] })),
	};
}

export interface RegistryCatalogRow {
	providerId: string;
	ports: string[];
	definitionCount: number;
	manifestIndexDigest: string;
}

export const registryCatalogProjection: Projection<RegistryCatalogRow> =
	defineProjection<RegistryCatalogRow>({
		name: "registry-catalog",
		key: (event) => (event.data as { providerId: string }).providerId,
		on: {
			[CLOUD_EVENTS.ProviderRegistered]: (_row, event) => {
				const data = event.data as {
					providerId: string;
					definitions: Array<{ port: string }>;
					manifestIndexDigest: string;
				};
				return {
					providerId: data.providerId,
					ports: data.definitions.map((d) => d.port).sort(),
					definitionCount: data.definitions.length,
					manifestIndexDigest: data.manifestIndexDigest,
				};
			},
		},
	});
