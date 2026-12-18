import type { JsonObject, JsonValue } from "../json.js";
import { isJsonArray } from "../json-value.js";
export interface YardSignal<Provider extends string> {
	readonly providerId: Provider;
	readonly kind: string;
	readonly payload: JsonObject;
	readonly observedAt?: string;
}
export interface NormalizedYardEvent {
	readonly type: string;
	readonly data: JsonObject;
	readonly occurredAt?: string;
}
type NativeFields = readonly (readonly [name: string, fallback?: string])[];
function ownField(payload: JsonObject, name: string): JsonValue | undefined {
	return Object.hasOwn(payload, name) ? payload[name] : undefined;
}
function references(payload: JsonObject, fields: NativeFields): JsonObject {
	return Object.fromEntries(
		fields.map(([name, fallback]) => [
			name,
			String(
				ownField(payload, name) ??
					(fallback === undefined ? undefined : ownField(payload, fallback)) ??
					"",
			),
		]),
	);
}
export function createYardEventFold<
	const Provider extends string,
	const Id extends string,
>(config: {
	providerId: Provider;
	resolverId: Id;
	label: string;
	progress: readonly string[];
	provisioned: readonly string[];
	ready: string;
	progressRefs: NativeFields;
	provisionedRefs: NativeFields;
	provisionedId: string;
	readyId: string;
	normalizeCapability: string;
	region: string;
	host: string;
	properties: readonly string[];
}) {
	const { providerId, label } = config;
	function normalize(
		signal: YardSignal<Provider>,
	): readonly NormalizedYardEvent[] {
		const at = signal.observedAt ?? new Date().toISOString();
		const p = signal.payload;
		const identity = {
			attemptId: String(p.attemptId ?? ""),
			idempotencyKey: String(p.idempotencyKey ?? ""),
			providerId,
		};
		if (config.progress.includes(signal.kind))
			return [
				{
					type: "yard.GenerationProgressed",
					data: {
						...identity,
						status: "started",
						externalRefs: references(p, config.progressRefs),
					},
					occurredAt: at,
				},
			];
		if (config.provisioned.includes(signal.kind))
			return [
				{
					type: "yard.GenerationProvisioned",
					data: {
						...identity,
						yardId: String(p.yardId ?? p[config.provisionedId] ?? ""),
						externalRefs: references(p, config.provisionedRefs),
					},
					occurredAt: at,
				},
			];
		if (signal.kind === config.ready) {
			const yardId = String(p.yardId ?? ownField(p, config.readyId) ?? "");
			return [
				{
					type: "yard.Registered",
					data: { yard: yardFromPayload(p) },
					occurredAt: at,
				},
				{ type: "yard.AttestationStarted", data: { yardId }, occurredAt: at },
				{ type: "yard.Attested", data: { yardId }, occurredAt: at },
				{
					type: "yard.Ready",
					data: { yardId, attemptId: identity.attemptId },
					occurredAt: at,
				},
			];
		}
		if (signal.kind === "generation.failed")
			return [
				{
					type: "yard.GenerationFailed",
					data: {
						...identity,
						failure: {
							code: String(p.code ?? `${providerId}-generation-failed`),
							message: String(p.message ?? `${label} yard generation failed`),
							retryable: p.retryable === true,
						},
					},
					occurredAt: at,
				},
			];
		return [
			{
				type: "yard.ProviderSignalNormalized",
				data: { providerId, kind: signal.kind, payload: p },
				occurredAt: at,
			},
		];
	}
	function descriptor() {
		return Object.freeze({
			schemaVersion: "hobo.primitive-resolver/v1" as const,
			id: config.resolverId,
			version: "1",
			providerId: providerId,
			primitiveKind: "yard" as const,
			slot: "event-store" as const,
			additive: false,
			source: "provider-default" as const,
			default: true,
			priority: 200,
			requiresCapabilities: Object.freeze(["event-store"]),
			providesCapabilities: Object.freeze([
				"event-store",
				"yard-inventory-fold",
				"yard-generation-fold",
				config.normalizeCapability,
			]),
			implementationRef: `${providerId}/resolvers/event-store-fold`,
			remediation: `Register ${config.resolverId} for Yard event-store folds on ${label} Yards`,
		});
	}

	function yardFromPayload(p: JsonObject) {
		const yardId = String(
			p.yardId ?? ownField(p, config.readyId) ?? `yard:${providerId}`,
		);
		const now = new Date().toISOString();
		return {
			schemaVersion: "hobo.yard-instance/v1",
			yardId,
			ownerTenantId: String(p.ownerTenantId ?? "local"),
			providerId,
			runtimeId: String(p.runtimeId ?? `${providerId}.yard-runtime/v1`),
			layout: {
				providerId,
				regions: isJsonArray(p.regions)
					? p.regions.map(String)
					: [config.region],
				require: ["managed-container-substrate", "private-network"],
				prefer: [],
				residency: [],
				isolation: [],
				network: ["private"],
				componentHosts: [],
				labels: {},
				properties: Object.fromEntries(
					config.properties.flatMap((name) => {
						const value = ownField(p, name);
						return value ? [[`${providerId}.${name}`, value]] : [];
					}),
				),
				camps: [],
			},
			capabilities: [
				"managed-container-substrate",
				"private-network",
				config.host,
			],
			status: "registering",
			health: { observedAt: now, generation: 1, signals: ["registered"] },
			capacity: { classes: { default: 100 }, reservations: {} },
			registryCatalogHash: `sha256:${providerId}-registry`,
			resolverCatalogHash: `sha256:${providerId}-resolvers-v1`,
			conformanceHash: `sha256:${providerId}-yard-conformance-v1`,
			labels: {},
			registrationSeq: 1,
		};
	}
	return { normalize, descriptor };
}
