import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import { Resource, type ResourceLike } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import {
	type AlchemyMappedPrimitive,
	type AlchemyPrimitiveInput,
	snapshotData,
} from "./bindle-contract.js";
import { AlchemyIacError } from "./errors.js";
import { acceptSynchronousTrue } from "./synchronous-result.js";

class ExternalCheckRunning extends Data.TaggedError("ExternalCheckRunning") {}
class ExternalVerificationUnavailable extends Data.TaggedError(
	"ExternalVerificationUnavailable",
) {}

export function existingConnection<const Type extends string, Services>(
	type: Type,
	check: Effect.Effect<void, unknown, Services>,
) {
	type Connection = Resource<
		Type,
		Record<string, never>,
		{ readonly reachable: boolean }
	>;
	const Connection = Resource<Connection>(type);
	const verify = check.pipe(
		Effect.catchDefect(() => Effect.fail(undefined)),
		Effect.mapError(() => ({
			_tag: "ConnectionUnavailable",
			message: "The declared connection could not be verified",
		})),
		Effect.as({ reachable: true }),
	);
	return Object.freeze({
		mapping: Object.freeze({
			resourceTypes: [type],
			operations: [],
			annotations: [],
			bindsEntrypoint: false,
			build(input: { readonly declaration: { readonly name: string } }) {
				return Effect.gen(function* () {
					const primary = yield* Connection(input.declaration.name, {});
					return { primary, resources: [primary], boundDependencies: [] };
				});
			},
		}),
		providers: () =>
			Provider.succeed(Connection, {
				read: ({ output }) => Effect.succeed(output),
				reconcile: () => verify,
				delete: () => Effect.void,
			}),
	});
}

export interface ExistingExternalClaim {
	readonly bindleName: string;
	readonly resourceName: string;
	readonly resourceType: string;
	readonly configuration: Readonly<{
		readonly runtime: "none";
		readonly kind: "external";
		readonly connectionString?: string;
		readonly endpoints?: Readonly<Record<string, string>>;
		readonly managedBy?: Readonly<{ provider: string; via: "marketplace" }>;
	}>;
}

const verifiedExternalMappings = new WeakSet<object>();
const verifiedExternalResources = new WeakMap<
	object,
	{
		readonly type: string;
		readonly validate: (input: AlchemyPrimitiveInput<unknown, unknown>) => void;
	}
>();

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
export function existingExternalConnection<const Type extends string, Services>(
	type: Type,
	options: {
		readonly check: Effect.Effect<void, unknown, Services>;
		readonly timeoutMs: number;
		readonly verify: (claim: ExistingExternalClaim) => boolean;
	},
) {
	const verify = options.verify;
	const timeoutMs = options.timeoutMs;
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000)
		throw new AlchemyIacError(
			"PRIMITIVE_UNSUPPORTED",
			"external check timeout is invalid",
		);
	if (!Effect.isEffect(options.check))
		throw new AlchemyIacError(
			"PRIMITIVE_UNSUPPORTED",
			"external check is invalid",
		);
	const checkEffect = options.check;
	let checkRunning = false;
	const check = Effect.uninterruptibleMask((restore) =>
		Effect.gen(function* () {
			if (checkRunning) return yield* new ExternalCheckRunning();
			checkRunning = true;
			const fiber = yield* checkEffect.pipe(
				Effect.ensuring(
					Effect.sync(() => {
						checkRunning = false;
					}),
				),
				Effect.forkDetach({ uninterruptible: false }),
			);
			return yield* restore(
				Fiber.join(fiber).pipe(
					Effect.timeout(timeoutMs),
					Effect.ensuring(
						Fiber.interrupt(fiber).pipe(
							Effect.forkDetach({ uninterruptible: false }),
							Effect.asVoid,
						),
					),
				),
			);
		}),
	);
	if (typeof verify !== "function")
		throw new AlchemyIacError(
			"PRIMITIVE_UNSUPPORTED",
			"external verifier is required",
		);
	let captured: ExistingExternalClaim | undefined;
	let capturedKey: string | undefined;
	const isVerified = (claim: ExistingExternalClaim): boolean => {
		try {
			return acceptSynchronousTrue(verify(claim));
		} catch {
			return false;
		}
	};
	const owner = existingConnection(
		type,
		Effect.suspend(() => {
			const claim = captured;
			if (claim === undefined || !isVerified(claim))
				return Effect.fail(new ExternalVerificationUnavailable());
			return check.pipe(
				Effect.flatMap(() =>
					captured === claim && isVerified(claim)
						? Effect.void
						: Effect.fail(new ExternalVerificationUnavailable()),
				),
			);
		}),
	);
	function validate(input: AlchemyPrimitiveInput<unknown, unknown>): void {
		const annotation = input.declaration.annotations[0];
		if (
			input.declaration.kind !== "external" ||
			input.declaration.annotations.length !== 1 ||
			annotation?.provider !== "hobo" ||
			annotation.option !== "dependency" ||
			Object.keys(input.dependencyDeclarations).length !== 0
		)
			throw new AlchemyIacError(
				"PRIMITIVE_UNSUPPORTED",
				"an external dependency declaration is required",
			);
		let configuration: ExistingExternalClaim["configuration"];
		try {
			const data = snapshotData(annotation.config) as Record<string, unknown>;
			if (
				Object.keys(data).some(
					(key) =>
						![
							"runtime",
							"kind",
							"connectionString",
							"endpoints",
							"managedBy",
						].includes(key),
				) ||
				data.runtime !== "none" ||
				data.kind !== "external" ||
				(data.connectionString !== undefined &&
					(typeof data.connectionString !== "string" ||
						data.connectionString.length === 0 ||
						data.connectionString.length > 4096))
			)
				throw new Error("invalid external declaration");
			if (data.endpoints !== undefined) {
				if (
					typeof data.endpoints !== "object" ||
					data.endpoints === null ||
					Array.isArray(data.endpoints)
				)
					throw new Error("invalid endpoints");
				const entries = Object.entries(data.endpoints);
				if (
					entries.length > 32 ||
					entries.some(
						([name, value]) =>
							name.length === 0 ||
							name.length > 128 ||
							typeof value !== "string" ||
							value.length === 0 ||
							value.length > 4096,
					)
				)
					throw new Error("invalid endpoints");
			}
			if (data.managedBy !== undefined) {
				if (
					typeof data.managedBy !== "object" ||
					data.managedBy === null ||
					Array.isArray(data.managedBy)
				)
					throw new Error("invalid ownership");
				const managed = data.managedBy as Record<string, unknown>;
				if (
					Object.keys(managed).length !== 2 ||
					typeof managed.provider !== "string" ||
					managed.provider.length === 0 ||
					managed.provider.length > 128 ||
					managed.via !== "marketplace"
				)
					throw new Error("invalid ownership");
			}
			configuration = data as ExistingExternalClaim["configuration"];
		} catch {
			throw new AlchemyIacError(
				"PRIMITIVE_UNSUPPORTED",
				"external configuration is invalid",
			);
		}
		const claim = Object.freeze({
			bindleName: input.bindleName,
			resourceName: input.declaration.name,
			resourceType: type,
			configuration,
		});
		const key = JSON.stringify(claim);
		if (
			(capturedKey !== undefined && capturedKey !== key) ||
			!isVerified(claim)
		)
			throw new AlchemyIacError(
				"PRIMITIVE_UNSUPPORTED",
				"external declaration was not verified",
			);
		if (captured === undefined) {
			captured = claim;
			capturedKey = key;
		}
	}
	const connection = Object.freeze({
		providers: owner.providers,
		mapping: Object.freeze({
			...owner.mapping,
			resourceTypes: Object.freeze([...owner.mapping.resourceTypes]),
			operations: Object.freeze([]),
			annotations: Object.freeze(["hobo:dependency"]),
			limitations: Object.freeze([
				"The host verifies and owns the existing connection; application binding and pricing require separate configuration.",
			]),
			validate,
			build(input: AlchemyPrimitiveInput<unknown, unknown>) {
				validate(input);
				return owner.mapping.build(input).pipe(
					Effect.map((mapped) => {
						verifiedExternalResources.set(mapped.primary, { type, validate });
						return mapped;
					}),
				);
			},
		}),
	});
	verifiedExternalMappings.add(connection.mapping);
	return connection;
}

/* oxlint-disable anti-slop/no-reflect-get */
export function existingExternalReachability(
	resource: ResourceLike,
	input: AlchemyPrimitiveInput<unknown, unknown>,
): Output.Output<boolean> {
	const binding = verifiedExternalResources.get(resource);
	if (!binding || resource.Type !== binding.type)
		throw new AlchemyIacError(
			"BINDLE_GRAPH_UNSUPPORTED",
			"external dependency has no verified connection mapping",
		);
	binding.validate(input);
	const reachable: unknown = Reflect.get(resource, "reachable");
	if (!Output.isOutput(reachable))
		throw new AlchemyIacError(
			"BINDLE_GRAPH_UNSUPPORTED",
			"external connection reachability is unavailable",
		);
	return reachable;
}
/* oxlint-enable anti-slop/no-reflect-get */

type ComposableExternalMapping = Readonly<{
	resourceTypes: readonly string[];
	validate(input: AlchemyPrimitiveInput<unknown, unknown>): void;
	build(
		input: AlchemyPrimitiveInput<unknown, unknown>,
	): Effect.Effect<AlchemyMappedPrimitive<unknown>, never, unknown>;
}>;

type ExternalOutput<T> =
	T extends Effect.Effect<infer Output, never, infer _Services>
		? Output
		: never;
type ExternalServices<T> =
	T extends Effect.Effect<infer _Output, never, infer Services>
		? Services
		: never;

/* oxlint-disable anti-slop/no-runtime-typeof */
export function composeExternalConnections<
	const Entries extends readonly Readonly<{
		name: string;
		mapping: ComposableExternalMapping;
	}>[],
>(entries: Entries) {
	if (entries.length < 1 || entries.length > 32)
		throw new AlchemyIacError(
			"PRIMITIVE_UNSUPPORTED",
			"one to thirty-two external mappings are required",
		);
	const byName = new Map<string, (typeof entries)[number]["mapping"]>();
	const types = new Set<string>();
	for (const { name, mapping } of entries) {
		const type = mapping.resourceTypes[0];
		if (
			typeof name !== "string" ||
			name.length === 0 ||
			name.length > 128 ||
			byName.has(name) ||
			!verifiedExternalMappings.has(mapping) ||
			mapping.resourceTypes.length !== 1 ||
			type === undefined ||
			types.has(type)
		)
			throw new AlchemyIacError(
				"PRIMITIVE_UNSUPPORTED",
				"external mappings need distinct names and resource types",
			);
		byName.set(name, mapping);
		types.add(type);
	}
	const select = (input: AlchemyPrimitiveInput<unknown, unknown>) => {
		const mapping = byName.get(input.declaration.name);
		if (mapping === undefined)
			throw new AlchemyIacError(
				"PRIMITIVE_UNSUPPORTED",
				"external declaration has no mapping",
			);
		return mapping;
	};
	return Object.freeze({
		resourceTypes: Object.freeze([...types]),
		operations: Object.freeze([]),
		annotations: Object.freeze(["hobo:dependency"]),
		bindsEntrypoint: false,
		limitations: Object.freeze([
			"The host verifies and owns each connection; application binding and pricing require separate configuration.",
		]),
		validate(input: AlchemyPrimitiveInput<unknown, unknown>) {
			select(input).validate(input);
		},
		build(input: AlchemyPrimitiveInput<unknown, unknown>) {
			return select(input).build(input) as Effect.Effect<
				ExternalOutput<ReturnType<Entries[number]["mapping"]["build"]>>,
				never,
				ExternalServices<ReturnType<Entries[number]["mapping"]["build"]>>
			>;
		},
	});
}
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
/* oxlint-enable anti-slop/no-runtime-typeof */
