/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type -- SAFETY: caller-supplied provider and transport capabilities are checked before use. */
import { types } from "node:util";
import type { Providers } from "@alchemy.run/rivet";
import type {
	AlchemyPrimitiveInput,
	AlchemyPrimitiveMapper,
} from "@hobo/iac-alchemy/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
import { bindRivetHttpSource } from "./rivet.js";
import {
	appendOwnData,
	matchesApplication,
	own,
	type RivetHttpKvApplication,
} from "./rivet-kv-application.js";
import {
	createRivetMultiPoolPrimitiveMappers,
	type RivetPoolSource,
} from "./rivet-multi.js";
import type { RivetHttpEntrypoint } from "./rivet-runtime.js";
import { inspectRivetRegistry } from "./rivet-source-boundary.js";
import { isRivetSynchronousTrue } from "./rivet-synchronous-authority.js";

export {
	createRivetHttpKvApplication,
	type RivetHttpKvApplication,
	type RivetHttpKvApplicationOptions,
	type RivetHttpKvScope,
} from "./rivet-kv-application.js";

const isProxy = types.isProxy;
const hasOwn = Object.hasOwn;
const freeze = Object.freeze;
const getOwnDescriptor = Object.getOwnPropertyDescriptor;
const isArray = Array.isArray;
const apply = Reflect.apply;
const nativeString = String;

export interface RivetHttpKvPoolClaim
	extends RivetPoolSource<RivetHttpEntrypoint> {
	readonly application: RivetHttpKvApplication;
}
export interface RivetHttpKvMapperOptions
	extends RivetPoolSource<RivetHttpEntrypoint> {
	readonly application: RivetHttpKvApplication;

	readonly verifyPool: (claim: RivetHttpKvPoolClaim) => boolean;
}
type HttpMapper<Requirements> = AlchemyPrimitiveMapper<
	RivetHttpEntrypoint,
	Requirements,
	Providers
> & {
	readonly validate: (
		input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
	) => void;
};
export type RivetHttpKvMappers<Requirements> = Readonly<
	Record<"api" | "web" | "service" | "ui", HttpMapper<Requirements>>
>;

export function createRivetHttpKvMappers<Requirements>(
	input: RivetHttpKvMapperOptions,
): RivetHttpKvMappers<Requirements> {
	const application = own(input, "application");
	const sourceInput = own(input, "source");
	const poolDigest = own(input, "poolDigest");
	const isolationDigest = own(input, "isolationDigest");
	const poolHost = own(input, "poolHost");
	const verifyPool = own(input, "verifyPool");
	if (
		!matchesApplication(application) ||
		typeof sourceInput !== "object" ||
		sourceInput === null ||
		typeof poolDigest !== "string" ||
		typeof isolationDigest !== "string" ||
		typeof poolHost !== "object" ||
		poolHost === null ||
		typeof verifyPool !== "function" ||
		isProxy(verifyPool)
	)
		throw new AlchemyIacError(
			"RIVET_POOL_UNVERIFIED",
			"the application and host pool must be verified",
		);
	const captured = application;
	// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: source shape and the private registry are checked by bindRivetHttpSource.
	const source = bindRivetHttpSource(
		sourceInput as RivetPoolSource<RivetHttpEntrypoint>["source"],
	);
	const matches = (entry: RivetPoolSource<RivetHttpEntrypoint>) => {
		try {
			if (
				!matchesApplication(captured) ||
				entry.source.binding !== captured.http ||
				entry.source.registry !== source.registry ||
				entry.source.sourceFence.environmentDigest !==
					captured.storage.semanticDigest ||
				entry.source.actorName !== captured.http.actorName ||
				entry.source.actorName === captured.storage.actorName
			)
				return false;
			const registry = inspectRivetRegistry(source.registry);
			return (
				registry?.names.length === 2 &&
				registry.actor(captured.http.actorName) === captured.http.actor &&
				registry.actor(captured.storage.actorName) === captured.storage.actor
			);
		} catch {
			return false;
		}
	};
	// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: the multi-pool builder validates and captures the host pool implementation.
	const mappers = createRivetMultiPoolPrimitiveMappers<
		RivetHttpEntrypoint,
		Requirements
	>(
		[
			{
				source,
				poolDigest,
				isolationDigest,
				poolHost: poolHost as RivetPoolSource<RivetHttpEntrypoint>["poolHost"],
			},
		],
		(entry) => {
			if (!matches(entry)) return false;
			try {
				return (
					isRivetSynchronousTrue(
						apply(verifyPool, undefined, [
							freeze({ ...entry, application: captured }),
						]),
					) && matches(entry)
				);
			} catch {
				return false;
			}
		},
	);
	const describe = (
		mapper: HttpMapper<Requirements>,
	): HttpMapper<Requirements> => {
		const limitations: string[] = [];
		const prior = mapper.limitations;
		if (prior !== undefined) {
			if (isProxy(prior) || !isArray(prior) || prior.length > 256)
				throw new AlchemyIacError(
					"RIVET_SOURCE_INVALID",
					"mapper limitations are invalid",
				);
			for (let index = 0; index < prior.length; index++) {
				const item = getOwnDescriptor(prior, nativeString(index));
				if (
					item === undefined ||
					!hasOwn(item, "value") ||
					typeof item.value !== "string"
				)
					throw new AlchemyIacError(
						"RIVET_SOURCE_INVALID",
						"mapper limitations are invalid",
					);
				appendOwnData(limitations, item.value);
			}
		}
		appendOwnData(
			limitations,
			"The colocated KV client is asynchronous and does not implement HoBo WASI or Bindle KV dependencies.",
		);
		return freeze({ ...mapper, limitations: freeze(limitations) });
	};
	return freeze({
		api: describe(mappers.api),
		web: describe(mappers.web),
		service: describe(mappers.service),
		ui: describe(mappers.ui),
	});
}
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type */
