import {
	type ClaimableOperationKeyDeriver,
	claimableOperationKey,
	claimablePublicResourceId,
	claimableResourceRef,
	RESOLVER_CONTRACT,
	type ResolveOutcome,
	type ResolveRequest,
} from "@hobo/core";
import { isJsonString } from "@hobo/core/json-value";
import {
	type ClaimableConfig,
	claimableProvider,
} from "@hobo/manifest-bindings/claimable";
import { parseSecretRef } from "@hobo/secrets-locators";
import {
	depositSecret,
	resolveSecret,
	type SecretCustodyPort,
	type SecretResolverPort,
} from "./custody.js";
import { UPSTASH_DEFINITION_ID, UPSTASH_PROVIDER_ID } from "./definition.js";
import type {
	UpstashTemporaryRedis,
	UpstashTemporaryRedisDriver,
} from "./driver.js";

export function createUpstashTemporaryRedisResolver(
	options: ClaimableConfig & {
		readonly driver: UpstashTemporaryRedisDriver;
		readonly custody: SecretCustodyPort;
		readonly secretResolver: SecretResolverPort;
		readonly deriveOperationKey: ClaimableOperationKeyDeriver;
	},
) {
	const config = Object.freeze({
		...options,
		scope: Object.freeze({ ...options.scope }),
	});

	async function input(request: ResolveRequest) {
		if (
			Object.keys(request.desired).some(
				(field) => field !== "idempotencyKey",
			) ||
			!isJsonString(request.desired.idempotencyKey) ||
			request.desired.idempotencyKey.length < 1 ||
			request.desired.idempotencyKey.length > 128
		)
			throw new Error(
				"Upstash temporary product requires only its stable UUID idempotency key",
			);
		const operationKey = await claimableOperationKey(
			config.scope,
			request,
			config.deriveOperationKey,
		);
		return {
			resourceRef: await claimableResourceRef(config.scope, request),
			idempotencyKey: operationKey,
		};
	}
	async function project(
		request: ResolveRequest,
		record: UpstashTemporaryRedis,
		action: ResolveOutcome["action"],
	): Promise<ResolveOutcome> {
		const resource = await input(request);
		const publicId = await claimablePublicResourceId(
			record.databaseId,
			resource.idempotencyKey,
		);
		const nativeIdentity = await depositSecret(
			config.custody,
			record.databaseId,
			{
				providerId: UPSTASH_PROVIDER_ID,
				resourceRef: resource.resourceRef,
				purpose: "native-resource-id",
			},
		);
		const claim = await depositSecret(config.custody, record.claim.claimUrl, {
			providerId: UPSTASH_PROVIDER_ID,
			resourceRef: `${config.scope.scopeId}/${record.resourceRef}`,
			purpose: "claim-url",
		});
		const binding = record.binding
			? await depositSecret(config.custody, JSON.stringify(record.binding), {
					providerId: UPSTASH_PROVIDER_ID,
					resourceRef: `${config.scope.scopeId}/${record.resourceRef}`,
					purpose: "capability-binding",
				})
			: undefined;
		const ready = record.expiresAtMs > config.clock();
		const projected: ResolveOutcome = {
			contract: RESOLVER_CONTRACT,
			action,
			physicalId: publicId,
			outputs: {
				endpointFingerprint: await claimablePublicResourceId(
					record.restEndpointHost,
					resource.idempotencyKey,
				),
				nativeIdentityRef: nativeIdentity.ref,
				observedAtMs: record.observedAtMs,
				expiresAtMs: record.expiresAtMs,
				expirySource: record.expirySource,
				claimRef: claim.ref,
				...(binding ? { bindingRef: binding.ref } : undefined),
				ready,
				operationConfirmed: ready,
				lifecycleStatus: ready ? "ready" : "unknown",
			},
			diagnostics: [],
		};
		let serialized = JSON.stringify(projected);
		for (;;) {
			const decoded = serialized.replace(/%[a-f0-9]{2}/giu, (encoded) =>
				String.fromCharCode(Number.parseInt(encoded.slice(1), 16)),
			);
			if (decoded === serialized) break;
			serialized = decoded;
		}
		serialized = serialized.toLowerCase().replaceAll("-", "");
		for (const hidden of [record.databaseId, resource.idempotencyKey])
			if (serialized.includes(hidden.toLowerCase().replaceAll("-", "")))
				throw new Error(
					"anonymous provider custody returned a capability-bearing public locator",
				);
		return projected;
	}
	return claimableProvider(config, {
		parseSecretRef,
		providerId: UPSTASH_PROVIDER_ID,
		productId: UPSTASH_DEFINITION_ID,
		providerIdempotentCreate: true,
		input,
		resolveSecret: (ref) => resolveSecret(config.secretResolver, ref),
		provision: async (request, resource) =>
			project(request, await config.driver.provision(resource), "create"),
		async observe(_request, initial, _resource, native) {
			await config.driver.observeMetrics(native);
			const ready = Number(initial.outputs.expiresAtMs) > config.clock();
			return {
				...initial,
				action: "adopt",
				outputs: {
					...initial.outputs,
					ready,
					operationConfirmed: ready,
					lifecycleStatus: ready ? "ready" : "unknown",
					observedAtMs: config.clock(),
				},
			};
		},
	});
}
