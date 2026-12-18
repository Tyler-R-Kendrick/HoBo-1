/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-reflect-apply, anti-slop/require-safety-comment-for-type-assertion */
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import type { DurableObject } from "@alchemy.run/rivet";
import type {
	AlchemyPrimitiveInput,
	AlchemyPrimitiveMapper,
	BindleForAlchemy,
} from "@hobo/iac-alchemy/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
import {
	type AlchemyRuntimeEffectProof,
	registerAlchemyRuntimeEffect,
} from "@hobo/iac-alchemy/provider";
import {
	type AlchemySourceClaim,
	type AlchemySourceFence,
	captureAlchemySourceFence,
	registerAlchemySource,
	verifyAlchemySourceFence,
} from "@hobo/iac-alchemy/source-fence";
import { isResource, type ResourceLike } from "alchemy/Resource";
import type { Stack } from "alchemy/Stack";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import {
	isRivetAsyncResult,
	isRivetSynchronousTrue,
} from "./rivet-synchronous-authority.js";
import {
	inspectRivetWebSocketDurableObject,
	own,
	type RivetWebSocketKvBinding,
} from "./rivet-websocket-durable-object.js";
import type { RivetWebSocketOutboundOptions } from "./rivet-websocket-outbound.js";

function captureResourceTypes(input: readonly string[]): readonly string[] {
	if (
		!Array.isArray(input) ||
		types.isProxy(input) ||
		Object.getPrototypeOf(input) !== Array.prototype ||
		input.length < 1 ||
		input.length > 256 ||
		Reflect.ownKeys(input).length !== input.length + 1
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"bounded resource types are required",
		);
	const result: string[] = [];
	for (let index = 0; index < input.length; index++) {
		const field = Object.getOwnPropertyDescriptor(input, String(index));
		if (
			!field?.enumerable ||
			!Object.hasOwn(field, "value") ||
			typeof field.value !== "string" ||
			field.value.length < 1 ||
			field.value.length > 200 ||
			/[\p{Cc}]/u.test(field.value) ||
			result.includes(field.value)
		)
			throw new AlchemyIacError(
				"RIVET_SOURCE_INVALID",
				"invalid resource type",
			);
		result.push(field.value);
	}
	if (!result.includes("Rivet.DurableObject"))
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"Rivet.DurableObject must be included",
		);
	return Object.freeze(result);
}

function strings(value: unknown): readonly string[] | undefined {
	if (
		!Array.isArray(value) ||
		types.isProxy(value) ||
		Object.getPrototypeOf(value) !== Array.prototype ||
		value.length > 256 ||
		Reflect.ownKeys(value).length !== value.length + 1
	)
		return undefined;
	const captured: string[] = [];
	for (let index = 0; index < value.length; index++) {
		const item = own(value, String(index));
		if (typeof item !== "string" || captured.includes(item)) return undefined;
		captured.push(item);
	}
	return captured;
}
export function disabledReplay(value: unknown): boolean {
	if (
		!Array.isArray(value) ||
		types.isProxy(value) ||
		Object.getPrototypeOf(value) !== Array.prototype ||
		value.length !== 1 ||
		Reflect.ownKeys(value).length !== 2
	)
		return false;
	const annotation = own(value, "0");
	return (
		own(annotation, "provider") === "hobo" &&
		own(annotation, "option") === "session-replay" &&
		own(own(annotation, "config"), "enabled") === false
	);
}

export interface RivetWebSocketMapperOptions<
	Entrypoint,
	Requirements,
	Services,
> {
	readonly object: Effect.Effect<unknown, never, Services>;
	readonly definition: BindleForAlchemy<Entrypoint, Requirements>;
	readonly sourceFence: AlchemySourceFence;
	readonly resourceTypes: readonly string[];
	readonly runtimeProgram: AlchemyRuntimeEffectProof;
	readonly verifyBinding: (input: {
		readonly claim: AlchemySourceClaim;
		readonly handler: string;
		readonly entrypoint: Entrypoint;
		readonly componentDigest: string;
		readonly instantiate: object;
		readonly pool: object;
		readonly object: object;
		readonly kv: RivetWebSocketKvBinding | undefined;
		readonly outbound: RivetWebSocketOutboundOptions | undefined;
	}) => boolean;
}

export function createRivetWebSocketBindleMapper<
	Entrypoint,
	Requirements,
	Services,
>(
	options: RivetWebSocketMapperOptions<Entrypoint, Requirements, Services>,
): AlchemyPrimitiveMapper<Entrypoint, Requirements, Services | Stack> {
	return createNativeWebSocketMapper(options, "websocket");
}

export function createNativeWebSocketMapper<Entrypoint, Requirements, Services>(
	options: RivetWebSocketMapperOptions<Entrypoint, Requirements, Services>,
	kind: "websocket" | "websocket-kv",
): AlchemyPrimitiveMapper<Entrypoint, Requirements, Services | Stack> {
	const object = options.object;
	const identity = inspectRivetWebSocketDurableObject(object);
	if (
		!identity ||
		identity.kind !== kind ||
		identity.id !== identity.applicationName ||
		!Effect.isEffect(identity.declaration)
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"a provider-created native WebSocket class is required",
		);
	const fence = captureAlchemySourceFence(options.sourceFence);
	if (!fence)
		throw new AlchemyIacError(
			"RIVET_SOURCE_UNVERIFIED",
			"an immutable source fence is required",
		);
	let sourcePath: string;
	try {
		sourcePath = identity.main.startsWith("file:")
			? fileURLToPath(identity.main)
			: identity.main;
	} catch {
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"the class source must be an absolute path or file URL",
		);
	}
	if (!isAbsolute(sourcePath) || sourcePath.length > 4096)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"the class source must be an absolute path",
		);
	const resourceTypes = captureResourceTypes(options.resourceTypes);
	const programFingerprint = own(options.runtimeProgram, "fingerprint");
	const verifyProgram = own(options.runtimeProgram, "verify");
	if (
		typeof programFingerprint !== "string" ||
		!/^sha256:[a-f0-9]{64}$/u.test(programFingerprint) ||
		typeof verifyProgram !== "function" ||
		types.isProxy(verifyProgram)
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_UNVERIFIED",
			"a host-attested runtime program fingerprint is required",
		);
	const runtimeProgram: AlchemyRuntimeEffectProof = Object.freeze({
		fingerprint: programFingerprint,
		verify: verifyProgram as AlchemyRuntimeEffectProof["verify"],
	});
	const { definition, verifyBinding } = options;
	if (definition !== identity.definition)
		throw new AlchemyIacError(
			"RIVET_SOURCE_MISMATCH",
			"the native class belongs to a different Bindle definition",
		);
	const entrypointField = Object.getOwnPropertyDescriptor(
		definition,
		"entrypoint",
	);
	if (
		!entrypointField ||
		!Object.hasOwn(entrypointField, "value") ||
		typeof entrypointField.value !== "function" ||
		types.isProxy(entrypointField.value)
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"the Bindle entrypoint resolver is required",
		);
	const entrypoint = Reflect.apply(entrypointField.value, definition, [
		identity.applicationName,
	]) as Entrypoint | undefined;
	if (isRivetAsyncResult(entrypoint))
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"the Bindle entrypoint resolver must be synchronous",
		);
	const resolver = entrypointField.value;
	const currentEntrypoint = () => {
		const current = Object.getOwnPropertyDescriptor(definition, "entrypoint");
		if (
			current === undefined ||
			!Object.hasOwn(current, "value") ||
			current.value !== resolver
		)
			return false;
		const resolved = Reflect.apply(resolver, definition, [
			identity.applicationName,
		]);
		return !isRivetAsyncResult(resolved) && resolved === entrypoint;
	};
	if (
		typeof entrypoint !== "function" ||
		types.isProxy(entrypoint) ||
		typeof verifyBinding !== "function" ||
		types.isProxy(verifyBinding)
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"an application entrypoint and verifier are required",
		);
	const claim: AlchemySourceClaim = Object.freeze({
		resourceId: identity.id,
		resourceType: "Rivet.DurableObject",
		bindleName: identity.bindleName,
		applicationName: identity.applicationName,
		sourceKind: "rivet-native-websocket",
		sourcePath: resolve(sourcePath),
		sourceDigest: fence.sourceDigest,
		environmentDigest: fence.environmentDigest,
		proofRef: fence.proofRef,
	});
	const verify = (candidate: AlchemySourceClaim): boolean => {
		try {
			return (
				!types.isProxy(candidate) &&
				inspectRivetWebSocketDurableObject(object) === identity &&
				currentEntrypoint() &&
				(Object.keys(claim) as (keyof AlchemySourceClaim)[]).every((key) => {
					const field = Object.getOwnPropertyDescriptor(candidate, key);
					return (
						field !== undefined &&
						Object.hasOwn(field, "value") &&
						field.value === claim[key]
					);
				}) &&
				verifyAlchemySourceFence(fence, candidate) &&
				isRivetSynchronousTrue(
					verifyBinding({
						claim: candidate,
						handler: identity.handler,
						entrypoint,
						componentDigest: identity.digest,
						instantiate: identity.instantiate,
						pool: identity.pool,
						kv: identity.kv,
						outbound: identity.outbound,
						object,
					}),
				) &&
				inspectRivetWebSocketDurableObject(object) === identity &&
				currentEntrypoint()
			);
		} catch {
			return false;
		}
	};
	const check = () => {
		if (!verify(claim))
			throw new AlchemyIacError(
				"RIVET_SOURCE_UNVERIFIED",
				"the WebSocket class, artifact, pool and entrypoint could not be verified",
			);
	};
	const validate = (input: AlchemyPrimitiveInput<Entrypoint, Requirements>) => {
		check();
		const declaration = own(input, "declaration");
		const dependencies = strings(own(declaration, "dependsOn"));
		const operations = strings(own(declaration, "declaredAllow"));
		const declarations = own(input, "dependencyDeclarations");
		if (
			own(input, "bindleName") !== identity.bindleName ||
			own(declaration, "kind") !== "websocket" ||
			own(declaration, "name") !== identity.applicationName ||
			own(declaration, "stableId") !==
				`websocket:${identity.applicationName}` ||
			own(input, "entrypoint") !== entrypoint ||
			dependencies === undefined ||
			dependencies.length !== 0 ||
			typeof declarations !== "object" ||
			declarations === null ||
			types.isProxy(declarations) ||
			Reflect.ownKeys(declarations).length !== 0 ||
			operations === undefined ||
			operations.length !== identity.allow.length ||
			operations.some((operation) => !identity.allow.includes(operation)) ||
			!disabledReplay(own(declaration, "annotations"))
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"the WebSocket declaration must match the captured application",
			);
	};
	const declarationEffect = identity.declaration as Effect.Effect<
		DurableObject,
		never,
		Services
	>;
	const supportedOperations = [
		"accept",
		"send",
		"subscribe",
		"broadcast",
		"close",
	];
	if (identity.outbound !== undefined) supportedOperations.push("connect");
	return Object.freeze({
		resourceTypes,
		operations: Object.freeze(supportedOperations),
		annotations: Object.freeze(["hobo:session-replay"]),
		bindsEntrypoint: true,
		limitations: Object.freeze([
			identity.outbound === undefined
				? "Outbound connections require an endpoint verifier."
				: "Outbound connections are restricted by the supplied endpoint verifier.",
			"Replay and additional ports are unsupported. The pool and every registered resource require pricing coverage.",
			"Locally requested closes produce an unclean local close callback; the peer outcome is unknown.",
		]),
		validate,
		build: (
			input: Parameters<
				AlchemyPrimitiveMapper<
					Entrypoint,
					Requirements,
					Services | Stack
				>["build"]
			>[0],
		) => {
			validate(input);
			const dependencies = own(input, "dependencies");
			if (
				typeof dependencies !== "object" ||
				dependencies === null ||
				types.isProxy(dependencies) ||
				Reflect.ownKeys(dependencies).length !== 0
			)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"WebSocket dependencies are unsupported",
				);
			return Effect.gen(function* () {
				check();
				const stack = yield* StackContext;
				const before = new Set(Object.keys(stack.resources));
				const primary = yield* declarationEffect;
				check();
				if (
					!isResource(primary) ||
					primary.Type !== "Rivet.DurableObject" ||
					primary.FQN !== identity.id
				)
					throw new AlchemyIacError(
						"RIVET_SOURCE_MISMATCH",
						"the native declaration returned a different resource",
					);
				registerAlchemySource(primary, { claim, verify });
				try {
					registerAlchemyRuntimeEffect(
						primary,
						["exports", "program"],
						runtimeProgram,
					);
				} catch {
					throw new AlchemyIacError(
						"RIVET_SOURCE_UNVERIFIED",
						"the Alchemy runtime program could not be verified",
					);
				}
				const resources: ResourceLike[] = [];
				for (const [key, resource] of Object.entries(stack.resources))
					if (!before.has(key)) {
						if (!isResource(resource) || !resourceTypes.includes(resource.Type))
							throw new AlchemyIacError(
								"PRIMITIVE_UNSUPPORTED",
								"the pool registered an undisclosed resource type",
							);
						resources.push(resource);
					}
				if (!resources.includes(primary))
					throw new AlchemyIacError(
						"RIVET_SOURCE_MISMATCH",
						"the native resource was not registered by this mapping",
					);
				return {
					primary,
					resources,
					boundDependencies: [],
					boundEntrypoint: entrypoint,
				};
			});
		},
	});
}
