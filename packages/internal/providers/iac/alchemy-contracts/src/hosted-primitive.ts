import { createHash } from "node:crypto";
import { types } from "node:util";
import type { Message } from "@bufbuild/protobuf";
import {
	isJsonBoolean,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json";
import { Resource, type ResourceLike } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import type { HostedPrimitiveProps as HostedState } from "./_generated/hosted_primitive_pb.js";
import {
	type AlchemyPrimitiveInput,
	type PrimitiveDeclaration,
	snapshotData,
	supportCallable,
	validName,
} from "./bindle-contract.js";
import { AlchemyIacError } from "./errors.js";
import { acceptSynchronousTrue } from "./synchronous-result.js";

const operations = Object.freeze({
	guardrail: Object.freeze(["check"] as const),
	experiment: Object.freeze(["assign", "expose", "analyze"] as const),
	"wasm-component": Object.freeze([] as const),
});
export type HostedPrimitiveKind = keyof typeof operations;
export interface HostedPrimitiveClaim {
	readonly bindleName: string;
	readonly declaration: PrimitiveDeclaration;
	readonly resourceType: string;
	readonly revision: string;
}
export type HostedPrimitiveProps = Readonly<
	Omit<HostedState, keyof Message | "kind" | "operations"> & {
		kind: HostedPrimitiveKind;
		operations: Readonly<HostedState["operations"]>;
	}
>;

function unsupported(): never {
	throw new AlchemyIacError(
		"PRIMITIVE_UNSUPPORTED",
		"hosted primitive requires an exact declaration and pinned implementation",
	);
}

function validateComponent(declaration: PrimitiveDeclaration) {
	const annotation = declaration.annotations.find(
		(item) => item.option === "dependency",
	);
	const replay = declaration.annotations.find(
		(item) => item.option === "session-replay",
	);
	if (replay) {
		const value = replay.config;
		if (
			replay.provider !== "hobo" ||
			!("enabled" in value) ||
			!isJsonBoolean(value.enabled) ||
			!("defaultSupply" in value) ||
			value.defaultSupply !== "kit-local-on" ||
			("sampleRate" in value &&
				(!isJsonNumber(value.sampleRate) ||
					value.sampleRate < 0 ||
					value.sampleRate > 1)) ||
			Object.keys(value).some(
				(key) => !["enabled", "defaultSupply", "sampleRate"].includes(key),
			)
		)
			unsupported();
	}
	if (
		declaration.annotations.length !== (replay ? 2 : 1) ||
		annotation?.provider !== "hobo" ||
		annotation.option !== "dependency"
	)
		unsupported();
	const config = annotation.config;
	if (
		Object.keys(config).some(
			(key) =>
				!["runtime", "kind", "source", "witWorld", "endpoints"].includes(key),
		) ||
		!("kind" in config) ||
		config.kind !== "wasm-component" ||
		!("runtime" in config) ||
		config.runtime !== "wasm" ||
		!("source" in config) ||
		!isJsonString(config.source) ||
		config.source.length > 4096 ||
		!config.source.trim() ||
		("witWorld" in config && !validName(config.witWorld)) ||
		("endpoints" in config &&
			(!isJsonObject(config.endpoints) ||
				Object.keys(config.endpoints).length > 32 ||
				Object.values(config.endpoints).some(
					(endpoint) =>
						!isJsonObject(endpoint) ||
						Object.keys(endpoint).some((key) => key !== "port") ||
						("port" in endpoint &&
							(!isJsonNumber(endpoint.port) ||
								!Number.isInteger(endpoint.port) ||
								endpoint.port < 1 ||
								endpoint.port > 65535)),
				)))
	)
		unsupported();
}

export function hostedPrimitiveDigest(claim: HostedPrimitiveClaim): string {
	return `sha256:${createHash("sha256")
		.update(
			JSON.stringify(snapshotData(claim), (_key, value) =>
				isJsonObject(value)
					? Object.fromEntries(
							Object.keys(value)
								.sort()
								.map((key) => [key, value[key]]),
						)
					: value,
			),
		)
		.digest("hex")}`;
}

export function hostedAlchemyPrimitive<
	const Type extends string,
	Kind extends HostedPrimitiveKind,
>(
	kind: Kind,
	type: Type,
	host: {
		readonly revision: string;
		readonly operations: readonly (typeof operations)[NoInfer<Kind>][number][];
		readonly verify: (claim: HostedPrimitiveClaim) => boolean;
	},
) {
	if (
		!host ||
		types.isProxy(host) ||
		["revision", "operations", "verify"].some((key) => {
			const field = Object.getOwnPropertyDescriptor(host, key);
			return !field?.enumerable || !Object.hasOwn(field, "value");
		})
	)
		unsupported();
	const { revision, verify } = host;
	const supported: readonly string[] = snapshotData(host.operations);
	const allowed: readonly string[] = operations[kind];
	if (
		!validName(kind) ||
		!Object.hasOwn(operations, kind) ||
		!Array.isArray(supported) ||
		supported.length > allowed.length ||
		new Set(supported).size !== supported.length ||
		supported.some((verb) => !allowed.includes(verb)) ||
		!validName(type) ||
		!validName(revision) ||
		!/^sha256:[0-9a-f]{64}$/u.test(revision) ||
		!supportCallable(verify)
	)
		unsupported();
	type Hosted = Resource<
		Type,
		HostedPrimitiveProps,
		{ readonly endpoint: string }
	>;
	const resource = Resource<Hosted>(type);
	const registered = new WeakMap<
		ResourceLike,
		{ readonly claim: HostedPrimitiveClaim; readonly resource: Hosted }
	>();
	function verified(claim: HostedPrimitiveClaim): void {
		let accepted = false;
		try {
			accepted = acceptSynchronousTrue(verify(claim));
		} catch {
			accepted = false;
		}
		if (!accepted)
			throw new AlchemyIacError(
				"BINDLE_VALIDATION_UNAVAILABLE",
				"hosted primitive verification failed",
			);
	}
	function capture(input: AlchemyPrimitiveInput<unknown, unknown>) {
		const claim = snapshotData({
			bindleName: input.bindleName,
			declaration: input.declaration,
			resourceType: type,
			revision,
		});
		const { declaration } = claim;
		if (
			declaration.kind !== kind ||
			input.entrypoint !== undefined ||
			Object.keys(input.dependencyDeclarations).length !== 0 ||
			declaration.declaredAllow.some((verb) => !supported.includes(verb))
		)
			unsupported();
		if (kind === "wasm-component") validateComponent(declaration);
		else if (declaration.annotations.length !== 0) unsupported();
		verified(claim);
		return claim;
	}
	return Object.freeze({
		resource,
		endpoint(
			owner: ResourceLike,
			bindleName: string,
			declaration: PrimitiveDeclaration,
		) {
			const entry = registered.get(owner);
			if (
				!entry ||
				hostedPrimitiveDigest({
					bindleName,
					declaration,
					resourceType: type,
					revision,
				}) !== hostedPrimitiveDigest(entry.claim)
			)
				unsupported();
			verified(entry.claim);
			return entry.resource.endpoint;
		},
		mapping: Object.freeze({
			resourceTypes: Object.freeze([type]),
			operations: supported,
			annotations: Object.freeze(
				kind === "wasm-component"
					? ["hobo:dependency", "hobo:session-replay"]
					: [],
			),
			limitations: Object.freeze([
				"Requires a host provider for the pinned implementation and a consumer mapper for application bindings.",
			]),
			bindsEntrypoint: false,
			validate(input: AlchemyPrimitiveInput<unknown, unknown>) {
				capture(input);
			},
			build(input: AlchemyPrimitiveInput<unknown, unknown>) {
				return Effect.gen(function* () {
					const claim = capture(input);
					const { declaration } = claim;
					const primary = yield* resource(declaration.name, {
						bindleName: claim.bindleName,
						kind,
						name: declaration.name,
						stableId: declaration.stableId,
						revision,
						operations: [...declaration.declaredAllow],
						declarationDigest: hostedPrimitiveDigest(claim),
					});
					registered.set(primary, { claim, resource: primary });
					return { primary, resources: [primary], boundDependencies: [] };
				});
			},
		}),
	});
}
