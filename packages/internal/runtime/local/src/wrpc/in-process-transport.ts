import type {
	ProviderHandlerStore,
	TransportInvocation,
	WitCodec,
	WrpcTransport,
} from "@hobo/core";
import type { JsonValue } from "@hobo/core/json";

export function createJsonWitCodec(): WitCodec {
	return Object.freeze({
		name: "json-wit",
		encode(value: JsonValue) {
			return structuredClone(value);
		},
		decode(value: JsonValue) {
			return structuredClone(value);
		},
	});
}

export function createInProcessTransport(options?: {
	codec?: WitCodec;
	store?: ProviderHandlerStore;
}): WrpcTransport & { readonly codec: WitCodec } {
	const codec = options?.codec ?? createJsonWitCodec();
	const store = options?.store;
	if (!store) {
		throw new Error("wrpc.in_process_store_required");
	}

	return Object.freeze({
		kind: "in-process" as const,
		codec,
		async invoke(invocation: TransportInvocation) {
			const handler = store.getHandler(
				invocation.link.providerId,
				invocation.link.exportInterface,
				invocation.operation,
			);
			if (!(handler instanceof Function)) {
				throw new Error(
					`wrpc.operation_not_found: ${invocation.link.exportInterface}.${invocation.operation}`,
				);
			}
			const encodedPayload = codec.encode(invocation.payload);
			const encodedResult = await handler(encodedPayload, invocation);
			return codec.decode(encodedResult);
		},
	});
}
