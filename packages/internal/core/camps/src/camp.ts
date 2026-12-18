/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-conditional-empty-object-spread, anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type */
import { must } from "@hobo/core/total-access";
import {
	type Camp,
	type CampConfig,
	type CampContract,
	EMPTY_RESOLVER_CONFIG,
	type JsonValue,
	type PrimitiveResolverConfig,
	type ResolverPin,
	type ResourceMappingInput,
	type ResourceMappingRule,
	TOPOLOGY_CONTRACT_VERSION,
} from "./types.js";

export const CAMP_PROVIDER_SELECTION_FORBIDDEN =
	"camp-provider-selection-forbidden" as const;

export function camp(name: string, config: CampConfig = {}): Camp {
	requireName("camp name", name);
	if (config.logicalId !== undefined && !validLogicalId(config.logicalId))
		throw new TypeError("camp logicalId must be a non-empty stable identity");

	const env = name.includes("/")
		? must(name.split("/").pop(), "name.split('/').pop()")
		: name;
	requireName("camp env", env);
	const id = env.replace(/-+$/gu, "") || env;
	const envType =
		config.envType === undefined
			? inferEnvType(env)
			: requireCampEnvironmentType(config.envType);
	const tier = config.tier;

	const require = canonicalizeStringList(config.require ?? []);
	const prefer = canonicalizeStringList(config.prefer ?? []);
	const labels = canonicalizeLabels(config.labels ?? {});
	const resolverConfig = parseResolverConfig(config.resolverConfig);
	const resourceMappings = parseResourceMappings(config.resourceMappings ?? []);
	const runtimeRequirements = config.runtimeRequirements ?? [];

	const result: Camp = {
		kind: "camp",
		contract: TOPOLOGY_CONTRACT_VERSION,
		id,
		name: id,
		...(config.logicalId !== undefined ? { logicalId: config.logicalId } : {}),
		env,
		envType,
		...(tier !== undefined ? { tier } : {}),
		require,
		prefer,
		labels,
		resolverConfig,
		resourceMappings,
		runtimeRequirements: canonicalizeStringList(runtimeRequirements),
	};
	return deepFreeze(result);
}

export function attachCampToYard(
	campObject: Camp,
	options: {
		readonly yardId: string;
		readonly providerId: string;
		readonly resolverConfig?: Partial<PrimitiveResolverConfig>;
		readonly resourceMappings?: readonly ResourceMappingInput[];
	},
): Camp {
	requireCampEnvironmentType(campObject.envType);
	requireName("yard id", options.yardId);
	requireName("provider id", options.providerId);
	if (
		campObject.logicalId !== undefined &&
		!validLogicalId(campObject.logicalId)
	)
		throw new TypeError("camp logicalId must be a non-empty stable identity");
	const origin = campObject.enclosingYardId;
	const moving = origin !== undefined && origin !== options.yardId;
	if (
		campObject.derivedProviderId !== undefined &&
		(!origin ||
			(origin === options.yardId &&
				campObject.derivedProviderId !== options.providerId))
	) {
		throw Object.assign(
			new Error(
				`Camp provider ${campObject.derivedProviderId} disagrees with Yard provider ${options.providerId}`,
			),
			{ code: CAMP_PROVIDER_SELECTION_FORBIDDEN },
		);
	}
	if (
		origin &&
		(!campObject.derivedProviderId ||
			!campObject.id.startsWith(`${origin}/`) ||
			campObject.id.slice(origin.length + 1).includes("/") ||
			!campObject.id.slice(origin.length + 1) ||
			!campObject.placementDeclaration ||
			!campObject.logicalId)
	)
		throw new Error(
			"Camp placement does not retain a valid provider-neutral declaration",
		);
	const localId = origin
		? campObject.id.slice(origin.length + 1)
		: campLocalId(campObject.id, options.providerId);
	const declaration =
		campObject.placementDeclaration ??
		(origin
			? undefined
			: {
					resolverConfig: campObject.resolverConfig,
					resourceMappings: campObject.resourceMappings,
				});
	const mergedResolvers = mergeResolverConfig(
		moving && declaration
			? declaration.resolverConfig
			: campObject.resolverConfig,
		parseResolverConfig(options.resolverConfig),
	);
	const mappings =
		options.resourceMappings !== undefined
			? parseResourceMappings(options.resourceMappings)
			: moving && declaration
				? declaration.resourceMappings
				: campObject.resourceMappings;

	return deepFreeze({
		...campObject,
		id: `${options.yardId}/${localId}`,
		name: `${options.yardId}/${localId}`,
		logicalId:
			campObject.logicalId ?? `${options.yardId}/${options.yardId}/${localId}`,
		...(declaration !== undefined ? { placementDeclaration: declaration } : {}),
		derivedProviderId: options.providerId,
		enclosingYardId: options.yardId,
		resolverConfig: mergedResolvers,
		resourceMappings: mappings,
	});
}

export function campToContract(campObject: Camp): CampContract {
	const localId = campObject.id.includes("/")
		? must(campObject.id.split("/").pop(), "campObject.id.split('/').pop()")
		: campObject.id;
	return deepFreeze({
		id: localId,
		...(campObject.logicalId ? { logicalId: campObject.logicalId } : {}),
		env: campObject.env,
		envType: requireCampEnvironmentType(campObject.envType),
		require: campObject.require,
		prefer: campObject.prefer,
		labels: campObject.labels,
		runtimeRequirements: campObject.runtimeRequirements,
	});
}

export function withResolvers(
	campObject: Camp,
	pins: Readonly<Record<string, string>>,
): Camp {
	const nextPins: ResolverPin[] = [
		...campObject.resolverConfig.pins,
		...Object.entries(pins).map(([slot, resolverId]) => ({
			slot,
			resolverId,
		})),
	];
	const slots = new Set<string>();
	for (const pin of nextPins) {
		if (slots.has(pin.slot)) {
			throw new Error(`duplicate resolver pin slot: ${pin.slot}`);
		}
		slots.add(pin.slot);
	}
	return deepFreeze({
		...campObject,
		resolverConfig: {
			...campObject.resolverConfig,
			pins: Object.freeze(nextPins),
		},
	});
}

function parseResolverConfig(
	input: Partial<PrimitiveResolverConfig> | undefined,
): PrimitiveResolverConfig {
	if (input === undefined) return EMPTY_RESOLVER_CONFIG;
	const pins = Object.freeze(
		(input.pins ?? []).map((p) => {
			if (!p.slot || !p.resolverId) {
				throw new TypeError("resolver pin requires slot and resolverId");
			}
			return Object.freeze({ slot: p.slot, resolverId: p.resolverId });
		}),
	);
	const slots = new Set<string>();
	for (const pin of pins) {
		if (slots.has(pin.slot)) {
			throw new Error(`duplicate resolver pin slot: ${pin.slot}`);
		}
		slots.add(pin.slot);
	}
	return deepFreeze({
		require: canonicalizeStringList(input.require ?? []),
		prefer: canonicalizeStringList(input.prefer ?? []),
		pins,
		properties: canonicalizeProperties(input.properties ?? {}),
		labels: canonicalizeLabels(input.labels ?? {}),
	});
}

function parseResourceMappings(
	rules: readonly ResourceMappingInput[],
): readonly ResourceMappingRule[] {
	return Object.freeze(
		rules.map((rule) => {
			return Object.freeze({
				selector: Object.freeze({ ...rule.selector }),
				...(rule.definitionId !== undefined
					? { definitionId: rule.definitionId }
					: {}),
				...(rule.resolverId !== undefined
					? { resolverId: rule.resolverId }
					: {}),
				...(rule.className !== undefined ? { className: rule.className } : {}),
				require: canonicalizeStringList(rule.require ?? []),
				prefer: canonicalizeStringList(rule.prefer ?? []),
				properties: canonicalizeProperties(rule.properties ?? {}),
			});
		}),
	);
}

function mergeResolverConfig(
	base: PrimitiveResolverConfig,
	overlay: PrimitiveResolverConfig,
): PrimitiveResolverConfig {
	const pinMap = new Map<string, string>();
	for (const p of base.pins) pinMap.set(p.slot, p.resolverId);
	for (const p of overlay.pins) pinMap.set(p.slot, p.resolverId);
	return deepFreeze({
		require: canonicalizeStringList([...base.require, ...overlay.require]),
		prefer: canonicalizeStringList([...base.prefer, ...overlay.prefer]),
		pins: Object.freeze(
			[...pinMap.entries()].map(([slot, resolverId]) =>
				Object.freeze({ slot, resolverId }),
			),
		),
		properties: canonicalizeProperties({
			...base.properties,
			...overlay.properties,
		}),
		labels: canonicalizeLabels({ ...base.labels, ...overlay.labels }),
	});
}

function toJsonValue(value: unknown): JsonValue {
	if (
		value === null ||
		typeof value === "boolean" ||
		typeof value === "number" ||
		typeof value === "string"
	) {
		return value;
	}
	if (Array.isArray(value)) {
		return Object.freeze(value.map(toJsonValue));
	}
	if (isPlainObject(value)) {
		return canonicalizeProperties(value as Record<string, unknown>);
	}
	throw new TypeError("resolver/resource properties must be JSON-safe");
}

function canonicalizeProperties(
	input: Readonly<Record<string, unknown>>,
): Readonly<Record<string, JsonValue>> {
	const keys = Object.keys(input).sort();
	const out: [string, JsonValue][] = [];
	for (const key of keys) {
		if (key === "resolverId") continue;
		if (
			/^(provider|providerId|subscriptionId|accountId|projectId|resourceGroup)$/i.test(
				key,
			)
		) {
			throw Object.assign(
				new Error(`provider-specific property key forbidden: ${key}`),
				{ code: CAMP_PROVIDER_SELECTION_FORBIDDEN },
			);
		}
		out.push([key, toJsonValue(input[key])]);
	}
	return Object.freeze(Object.fromEntries(out));
}

function canonicalizeStringList(values: readonly string[]): readonly string[] {
	return Object.freeze([...new Set(values.filter((v) => v.length > 0))].sort());
}

function canonicalizeLabels(
	labels: Readonly<Record<string, string>> | Record<string, string>,
): Readonly<Record<string, string>> {
	const source = labels ?? {};
	const keys = Object.keys(source).sort();
	const out: [string, string][] = [];
	for (const key of keys) {
		const value = must(source[key], `labels.${key}`);
		if (/^(provider|providerId|resolverId)$/i.test(key)) {
			throw Object.assign(
				new Error(`provider-specific label forbidden: ${key}`),
				{ code: CAMP_PROVIDER_SELECTION_FORBIDDEN },
			);
		}
		out.push([key, value]);
	}
	return Object.freeze(Object.fromEntries(out));
}

export function requireCampEnvironmentType(value: unknown): string {
	if (typeof value !== "string" || value.trim().length === 0)
		throw new TypeError(
			"Camp envType must be an explicit, nonblank environment type",
		);
	return value;
}

function campLocalId(name: string, providerId: string): string {
	const suffix = `-${providerId}`;
	if (
		name.length > suffix.length &&
		name.toLowerCase().endsWith(suffix.toLowerCase())
	) {
		return name.slice(0, -suffix.length).replace(/-+$/gu, "") || name;
	}
	return name;
}

function inferEnvType(env: string): string {
	if (/^(prod|production)$/i.test(env)) return "production";
	if (/^staging$/i.test(env)) return "staging";
	if (/^(preview|pr|ephemeral)$/i.test(env)) return "ephemeral";
	if (/^(dev|development|local)$/i.test(env)) return "development";
	return env;
}

function requireName(label: string, value: string): void {
	if (value.length === 0) {
		throw new TypeError(`${label} must be a non-empty string`);
	}
}

function validLogicalId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 512 &&
		value === value.trim() &&
		!Array.from(value).some((character) => {
			const code = character.charCodeAt(0);
			return code < 32 || code === 127;
		})
	);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function deepFreeze<T>(value: T): T {
	if (!value || typeof value !== "object" || Object.isFrozen(value)) {
		return value;
	}
	for (const child of Object.values(value as object)) {
		deepFreeze(child);
	}
	return Object.freeze(value);
}
