/* oxlint-disable anti-slop/no-runtime-typeof */
import { types } from "node:util";
import { AlchemyIacError, type BindleForAlchemy } from "@hobo/iac-alchemy";
import {
	type BindleKvGrant,
	type BindleResourceGraph,
	compileBindleKvGrants,
} from "@hobo/runtime-core/bindle-kv-grants";
import {
	type AsyncKvPort,
	type AsyncKvWitHost,
	type BindleKvClaim,
	createBindleKvScope,
} from "@hobo/runtime-core/bindle-kv-host";
import { includesBounded } from "./rivet-bounded-array.js";
import { isRivetAsyncResult } from "./rivet-composition-support.js";
import {
	createRivetHttpKvApplication,
	type RivetHttpKvApplication,
	type RivetHttpKvApplicationOptions,
} from "./rivet-http-kv.js";
import type { RivetHttpEntrypoint } from "./rivet-runtime.js";

export interface RivetBindleKvApplicationOptions
	extends Omit<RivetHttpKvApplicationOptions, "application"> {
	readonly graph: BindleResourceGraph;
	readonly resourceName: string;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly verifyKv: (claim: BindleKvClaim) => boolean;
	readonly application: (
		store: AsyncKvPort,
		wit: AsyncKvWitHost,
	) => (request: Request) => Response | Promise<Response>;
}
export interface RivetBindleKvApplication {
	readonly application: RivetHttpKvApplication;
	readonly grant: BindleKvGrant;
}
interface Capture {
	readonly application: RivetHttpKvApplication;
	readonly grant: BindleKvGrant;
	readonly bindleName: string;
	readonly applicationName: string;
}
const applications = new WeakMap<RivetBindleKvApplication, Capture>();
const apply = Reflect.apply;
const weakGet = WeakMap.prototype.get;
const weakSet = WeakMap.prototype.set;
function invalid(): never {
	throw new AlchemyIacError(
		"BINDLE_GRAPH_UNSUPPORTED",
		"the key-value dependency does not match the verified application",
	);
}
export function inspectRivetBindleKvApplication(
	input: RivetBindleKvApplication,
): Capture | undefined {
	try {
		return apply(weakGet, applications, [input]);
	} catch {
		return undefined;
	}
}
export function createRivetBindleKvApplication(
	options: RivetBindleKvApplicationOptions,
): RivetBindleKvApplication {
	if (
		typeof options !== "object" ||
		options === null ||
		types.isProxy(options) ||
		(Object.getPrototypeOf(options) !== Object.prototype &&
			Object.getPrototypeOf(options) !== null)
	)
		return invalid();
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
		"verifyKv",
		"application",
	];
	const keys = Reflect.ownKeys(options);
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index];
		if (
			typeof key !== "string" ||
			(key !== "authorizationTimeoutMs" && !includesBounded(required, key))
		)
			return invalid();
		const field = Object.getOwnPropertyDescriptor(options, key);
		if (!field || !Object.hasOwn(field, "value") || !field.enumerable)
			return invalid();
	}
	for (let index = 0; index < required.length; index++) {
		const key = required[index];
		if (key === undefined || !Object.hasOwn(options, key)) return invalid();
	}
	const {
		graph,
		resourceName,
		maxInFlight,
		timeoutMs,
		verifyKv,
		application,
		...httpOptions
	} = options;
	const grants = compileBindleKvGrants(graph);
	const grant = grants[0];
	if (
		grants.length !== 1 ||
		!grant ||
		grant.resourceName !== resourceName ||
		graph.applicationName !== options.actorName ||
		typeof verifyKv !== "function" ||
		types.isProxy(verifyKv) ||
		typeof application !== "function" ||
		types.isProxy(application) ||
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 1000 ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 300_000
	)
		return invalid();
	const snapshot: BindleResourceGraph = Object.freeze({
		bindleName: graph.bindleName,
		applicationName: graph.applicationName,
		resources: Object.freeze({
			[graph.applicationName]: Object.freeze({
				kind: "application",
				name: graph.applicationName,
				declaredAllow: Object.freeze([]),
				dependsOn: Object.freeze(["kv"]),
			}),
			[resourceName]: Object.freeze({
				kind: "kv",
				name: resourceName,
				declaredAllow: grant.allow,
				dependsOn: Object.freeze([]),
			}),
		}),
		edges: Object.freeze([
			Object.freeze({ from: graph.applicationName, to: resourceName }),
		]),
	});
	const bound = createRivetHttpKvApplication({
		...httpOptions,
		application: (client) => {
			const scoped = createBindleKvScope(snapshot, resourceName, client, {
				maxInFlight,
				timeoutMs,
				verify: verifyKv,
			});
			return application(scoped.store, scoped.wit);
		},
	});
	const result = Object.freeze({ application: bound, grant });
	apply(weakSet, applications, [
		result,
		Object.freeze({
			application: bound,
			grant,
			bindleName: snapshot.bindleName,
			applicationName: snapshot.applicationName,
		}),
	]);
	return result;
}
export function bindRivetBindleKvEntrypoint<Requirements>(
	bindle: BindleForAlchemy<RivetHttpEntrypoint, Requirements>,
	application: RivetBindleKvApplication,
): BindleForAlchemy<RivetHttpEntrypoint, Requirements> {
	const captured = inspectRivetBindleKvApplication(application);
	if (
		!captured ||
		typeof bindle !== "object" ||
		bindle === null ||
		types.isProxy(bindle)
	)
		return invalid();
	const fields = ["name", "resources", "edges", "requirements", "entrypoint"];
	for (let i = 0; i < fields.length; i++) {
		const key = fields[i];
		if (!key) return invalid();
		const field = Object.getOwnPropertyDescriptor(bindle, key);
		if (!field || !Object.hasOwn(field, "value")) return invalid();
	}
	const connectors = Object.getOwnPropertyDescriptor(bindle, "connectors");
	if (connectors && !Object.hasOwn(connectors, "value")) return invalid();
	const entrypoint = bindle.entrypoint;
	if (
		bindle.name !== captured.bindleName ||
		typeof entrypoint !== "function" ||
		types.isProxy(entrypoint)
	)
		return invalid();
	const previous: unknown = apply(entrypoint, bindle, [
		captured.applicationName,
	]);
	if (
		isRivetAsyncResult(previous) ||
		(previous !== undefined &&
			previous !== captured.application.http.entrypoint)
	)
		return invalid();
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
