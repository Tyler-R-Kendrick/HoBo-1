/* oxlint-disable anti-slop/no-runtime-typeof */
import { types } from "node:util";
import type { BindleForAlchemy } from "@hobo/iac-alchemy/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
import type {
	BindleBucketGrant,
	BindleResourceGraph,
} from "@hobo/runtime-core/bindle-bucket-grants";
import type { BindleKvGrant } from "@hobo/runtime-core/bindle-kv-grants";
import type { RivetBindleBucketApplicationOptions } from "./rivet-bindle-bucket.js";
import type { RivetBindleKvApplicationOptions } from "./rivet-bindle-kv.js";
import { includesBounded } from "./rivet-bounded-array.js";
import { isRivetAsyncResult } from "./rivet-composition-support.js";
import type { RivetHttpKvApplication } from "./rivet-kv-application.js";
import type { RivetHttpEntrypoint } from "./rivet-runtime.js";

type StorageGrant = BindleBucketGrant | BindleKvGrant;
export interface StorageCapture {
	readonly application: RivetHttpKvApplication;
	readonly grant: StorageGrant;
	readonly bindleName: string;
	readonly applicationName: string;
}
const apply = Reflect.apply;

function invalid(kind: "bucket" | "kv"): never {
	throw new AlchemyIacError(
		"BINDLE_GRAPH_UNSUPPORTED",
		"the " +
			(kind === "bucket" ? "bucket" : "key-value") +
			" dependency does not match the verified application",
	);
}

export function prepareStorage<
	Grant extends StorageGrant,
	Options extends
		| RivetBindleBucketApplicationOptions
		| RivetBindleKvApplicationOptions,
>(
	options: Options,
	kind: "bucket" | "kv",
	compile: (graph: BindleResourceGraph) => readonly Grant[],
) {
	const verifier = kind === "bucket" ? "verifyBucket" : "verifyKv";
	if (
		typeof options !== "object" ||
		options === null ||
		types.isProxy(options) ||
		(Object.getPrototypeOf(options) !== Object.prototype &&
			Object.getPrototypeOf(options) !== null)
	)
		return invalid(kind);
	const required = [
		"actorName",
		"storage",
		"transport",
		"verifyScope",
		"authorize",
		"graph",
		"resourceName",
		"maxInFlight",
		"timeoutMs",
		verifier,
		"application",
	];
	const keys = Reflect.ownKeys(options);
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index];
		if (
			typeof key !== "string" ||
			(key !== "authorizationTimeoutMs" && !includesBounded(required, key))
		)
			return invalid(kind);
		const field = Object.getOwnPropertyDescriptor(options, key);
		if (!field || !Object.hasOwn(field, "value") || !field.enumerable)
			return invalid(kind);
	}
	for (let index = 0; index < required.length; index++) {
		const key = required[index];
		if (key === undefined || !Object.hasOwn(options, key)) return invalid(kind);
	}

	const validated = { ...options };
	const { graph, resourceName, maxInFlight, timeoutMs, application } =
		validated;
	const verify: unknown = Object.getOwnPropertyDescriptor(
		validated,
		verifier,
	)?.value;
	const grants = compile(graph);
	const grant = grants[0];
	if (
		grants.length !== 1 ||
		!grant ||
		grant.resourceName !== resourceName ||
		graph.applicationName !== validated.actorName ||
		typeof verify !== "function" ||
		types.isProxy(verify) ||
		typeof application !== "function" ||
		types.isProxy(application) ||
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 1000 ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 300_000
	)
		return invalid(kind);
	const snapshot: BindleResourceGraph = Object.freeze({
		bindleName: graph.bindleName,
		applicationName: graph.applicationName,
		resources: Object.freeze({
			[graph.applicationName]: Object.freeze({
				kind: "application",
				name: graph.applicationName,
				declaredAllow: Object.freeze([]),
				dependsOn: Object.freeze([kind]),
			}),
			[resourceName]: Object.freeze({
				kind,
				name: resourceName,
				declaredAllow: grant.allow,
				dependsOn: Object.freeze([]),
			}),
		}),
		edges: Object.freeze([
			Object.freeze({ from: graph.applicationName, to: resourceName }),
		]),
	});

	return { grant, snapshot, validated };
}
export function bindStorageEntrypoint<Requirements>(
	bindle: BindleForAlchemy<RivetHttpEntrypoint, Requirements>,
	captured: StorageCapture | undefined,
	kind: "bucket" | "kv",
): BindleForAlchemy<RivetHttpEntrypoint, Requirements> {
	if (
		!captured ||
		typeof bindle !== "object" ||
		bindle === null ||
		types.isProxy(bindle)
	)
		return invalid(kind);
	const fields = ["name", "resources", "edges", "requirements", "entrypoint"];
	for (let i = 0; i < fields.length; i++) {
		const key = fields[i];
		if (!key) return invalid(kind);
		const field = Object.getOwnPropertyDescriptor(bindle, key);
		if (!field || !Object.hasOwn(field, "value")) return invalid(kind);
	}
	const connectors = Object.getOwnPropertyDescriptor(bindle, "connectors");
	if (connectors && !Object.hasOwn(connectors, "value")) return invalid(kind);
	const entrypoint = bindle.entrypoint;
	if (
		bindle.name !== captured.bindleName ||
		typeof entrypoint !== "function" ||
		types.isProxy(entrypoint)
	)
		return invalid(kind);
	const previous: unknown = apply(entrypoint, bindle, [
		captured.applicationName,
	]);
	if (
		isRivetAsyncResult(previous) ||
		(previous !== undefined &&
			previous !== captured.application.http.entrypoint)
	)
		return invalid(kind);
	const bound = {
		name: bindle.name,
		resources: bindle.resources,
		edges: bindle.edges,
		requirements: bindle.requirements,
		entrypoint: (name: string) =>
			name === captured.applicationName
				? captured.application.http.entrypoint
				: apply(entrypoint, bindle, [name]),
	};
	if (connectors !== undefined)
		Object.defineProperty(bound, "connectors", {
			value: connectors.value,
			enumerable: true,
		});
	return Object.freeze(bound);
}
/* oxlint-enable anti-slop/no-runtime-typeof */
