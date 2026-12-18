import { createHash } from "node:crypto";
import {
	cloneAsJson,
	isJsonObject,
	type JsonObject,
	type JsonValue,
} from "@hobo/core/json";

export const BINDLE_FEATURES_SCHEMA = "hobo.bindle-features/v1" as const;

export type FeatureState = "ENABLED" | "DISABLED";

export type FeatureFlagSpec = Readonly<{
	state?: FeatureState;
	variants?: Readonly<Record<string, boolean | string | number>>;
	defaultVariant?: string;
	targeting?: Readonly<{
		fractional?: Readonly<{
			key: readonly string[];
			variants: readonly Readonly<Record<string, number>>[];
		}>;
		stickyKey?: string;
		rules?: readonly Readonly<{
			attribute: string;
			equals: string;
			variant: string;
		}>[];
	}>;
	percentage?: number;
	killSwitch?: boolean;
	metadata?: Readonly<Record<string, string>>;
}>;

export type FeaturesDeclaration = Readonly<{
	schemaVersion: typeof BINDLE_FEATURES_SCHEMA;
	features: Readonly<Record<string, FeatureFlagSpec>>;
	contentHash: `sha256:${string}`;
}>;

export type ExperimentSpec = Readonly<{
	flag: string;
	variants: readonly string[];
	allocation?: Readonly<{
		weights?: Readonly<Record<string, number>>;
	}>;
	metrics?: readonly string[];
}>;

export type ExperimentDeclaration = Readonly<{
	schemaVersion: typeof BINDLE_FEATURES_SCHEMA;
	name: string;
	spec: ExperimentSpec;
	contentHash: `sha256:${string}`;
}>;

export type RolloutStageSpec = Readonly<{
	percent: number;
	duration?: string;
	analysis?: Readonly<{
		slo?: string;
		golden?: boolean;
		guardrailMetric?: string;
	}>;
}>;

export type RolloutSpec = Readonly<{
	name: string;
	flag: string;
	stages: readonly RolloutStageSpec[];
	traffic?: "flag-only" | "gateway-weighted";
	autoRollback?: boolean;
}>;

export type RolloutDeclaration = Readonly<{
	schemaVersion: typeof BINDLE_FEATURES_SCHEMA;
	spec: RolloutSpec;
	contentHash: `sha256:${string}`;
}>;

export function features(
	defs: Readonly<Record<string, FeatureFlagSpec>>,
): FeaturesDeclaration {
	const featuresMap: Record<string, FeatureFlagSpec> = {};
	for (const [key, spec] of Object.entries(defs)) {
		if (!key) throw new TypeError("feature key required");
		featuresMap[key] = Object.freeze(parseFeatureSpec(spec));
	}
	const body = {
		schemaVersion: BINDLE_FEATURES_SCHEMA,
		features: featuresMap,
	};
	const contentHash = `sha256:${createHash("sha256")
		.update(stableStringify(cloneAsJson(body)))
		.digest("hex")}` as const;
	return Object.freeze({
		schemaVersion: BINDLE_FEATURES_SCHEMA,
		features: Object.freeze(featuresMap),
		contentHash,
	});
}

export function experiment(
	name: string,
	spec: ExperimentSpec,
): ExperimentDeclaration {
	if (!name) throw new TypeError("experiment name required");
	if (!spec.flag) throw new TypeError("experiment.flag required");
	if (!spec.variants?.length) {
		throw new TypeError("experiment.variants required");
	}
	const frozen: ExperimentSpec = Object.freeze({
		flag: spec.flag,
		variants: Object.freeze([...spec.variants]),
		...(spec.allocation !== undefined
			? { allocation: Object.freeze({ ...spec.allocation }) }
			: undefined),
		...(spec.metrics !== undefined
			? { metrics: Object.freeze([...spec.metrics]) }
			: undefined),
	});
	const body = { schemaVersion: BINDLE_FEATURES_SCHEMA, name, spec: frozen };
	const contentHash = `sha256:${createHash("sha256")
		.update(stableStringify(cloneAsJson(body)))
		.digest("hex")}` as const;
	return Object.freeze({
		schemaVersion: BINDLE_FEATURES_SCHEMA,
		name,
		spec: frozen,
		contentHash,
	});
}

export function rollout(spec: RolloutSpec): RolloutDeclaration {
	if (!spec.name || !spec.flag) {
		throw new TypeError("rollout requires name and flag");
	}
	if (!spec.stages?.length) {
		throw new TypeError("rollout.stages required");
	}
	const frozen: RolloutSpec = Object.freeze({
		name: spec.name,
		flag: spec.flag,
		stages: Object.freeze(
			spec.stages.map((s) =>
				Object.freeze({
					percent: s.percent,
					...(s.duration !== undefined ? { duration: s.duration } : undefined),
					...(s.analysis !== undefined
						? { analysis: Object.freeze({ ...s.analysis }) }
						: undefined),
				}),
			),
		),
		traffic: spec.traffic ?? "flag-only",
		autoRollback: spec.autoRollback !== false,
	});
	const body = { schemaVersion: BINDLE_FEATURES_SCHEMA, spec: frozen };
	const contentHash = `sha256:${createHash("sha256")
		.update(stableStringify(cloneAsJson(body)))
		.digest("hex")}` as const;
	return Object.freeze({
		schemaVersion: BINDLE_FEATURES_SCHEMA,
		spec: frozen,
		contentHash,
	});
}

export function featureSpecsToStoreInputs(decl: FeaturesDeclaration): readonly {
	readonly key: string;
	readonly state?: FeatureState;
	readonly percentage?: number;
	readonly variants?: Readonly<Record<string, boolean | string | number>>;
	readonly defaultVariant?: string;
	readonly killSwitch?: boolean;
	readonly metadata?: Readonly<Record<string, string>>;
	readonly targeting?: NonNullable<FeatureFlagSpec["targeting"]>;
}[] {
	return Object.freeze(
		Object.entries(decl.features).map(([key, spec]) => {
			const defaultVariant = spec.defaultVariant ?? "control";
			const variants = spec.variants ?? {
				control: false,
				treatment: true,
			};
			return Object.freeze({
				key,
				state: spec.state ?? "ENABLED",
				percentage: spec.percentage ?? 100,
				variants,
				defaultVariant,
				killSwitch: spec.killSwitch === true,
				...(spec.metadata !== undefined
					? { metadata: spec.metadata }
					: undefined),
				...(spec.targeting !== undefined
					? { targeting: spec.targeting }
					: undefined),
			});
		}),
	);
}

const featureFields = {
	state: true,
	variants: true,
	defaultVariant: true,
	targeting: true,
	percentage: true,
	killSwitch: true,
	metadata: true,
} satisfies Record<keyof FeatureFlagSpec, true>;

function parseFeatureSpec(spec: FeatureFlagSpec): FeatureFlagSpec {
	for (const field of Object.keys(spec)) {
		if (!Object.hasOwn(featureFields, field))
			throw new TypeError(`Unknown feature field: ${field}`);
	}
	if (
		spec.state !== undefined &&
		spec.state !== "ENABLED" &&
		spec.state !== "DISABLED"
	) {
		throw new TypeError("Feature state must be ENABLED or DISABLED");
	}
	return {
		state: spec.state ?? "ENABLED",
		...(spec.variants !== undefined
			? { variants: Object.freeze({ ...spec.variants }) }
			: undefined),
		...(spec.defaultVariant !== undefined
			? { defaultVariant: spec.defaultVariant }
			: undefined),
		...(spec.targeting !== undefined
			? { targeting: spec.targeting }
			: undefined),
		...(spec.percentage !== undefined
			? { percentage: spec.percentage }
			: undefined),
		killSwitch: spec.killSwitch === true,
		...(spec.metadata !== undefined
			? { metadata: Object.freeze({ ...spec.metadata }) }
			: undefined),
	};
}

function stableStringify(value: JsonValue): string {
	if (value === null || !isJsonObject(value)) {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map(stableStringify).join(",")}]`;
	}
	const obj = value as JsonObject;
	const entries = Object.entries(obj).sort(([left], [right]) =>
		left < right ? -1 : 1,
	);
	return `{${entries.map(([k, entry]) => `${JSON.stringify(k)}:${stableStringify(entry ?? null)}`).join(",")}}`;
}
