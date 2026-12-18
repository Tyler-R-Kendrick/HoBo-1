/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-object-parameters */
import { types } from "node:util";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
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
import { appendBounded } from "./rivet-bounded-array.js";
import { isRivetAsyncResult } from "./rivet-composition-support.js";
import {
	createRivetAsyncKvClient,
	type RivetAsyncKvTransport,
} from "./rivet-kv-client.js";
import {
	isRivetAsyncKvBinding,
	type RivetAsyncKvBinding,
} from "./rivet-kv-runtime.js";

export interface RivetKvRecordOptions {
	readonly actorName: string;
	readonly resourceName: string;
	readonly graph: BindleResourceGraph;
	readonly storage: RivetAsyncKvBinding;
	readonly transport: RivetAsyncKvTransport;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly verifyScope: (
		claim: Readonly<{
			httpActorName: string;
			storage: RivetAsyncKvBinding;
			transport: RivetAsyncKvTransport;
		}>,
	) => boolean;
	readonly verifyKv: (claim: BindleKvClaim) => boolean;
}
export interface RivetKvRecordBinding {
	readonly actorName: string;
	readonly bindleName: string;
	readonly storage: RivetAsyncKvBinding;
	readonly grant: BindleKvGrant;
	readonly store: AsyncKvPort;
	readonly wit: AsyncKvWitHost;
}
const bindings = new WeakMap<RivetKvRecordBinding, () => boolean>();
const apply = Reflect.apply;
const weakGet = WeakMap.prototype.get;
const weakSet = WeakMap.prototype.set;
function invalid(): never {
	throw new AlchemyIacError(
		"RIVET_SOURCE_INVALID",
		"the key-value binding is invalid",
	);
}
function boundedAuthority<T>(
	check: (claim: T) => boolean,
	maximum: number,
): (claim: T) => boolean {
	let occupied = 0;
	return (claim) => {
		if (occupied >= maximum) return false;
		occupied++;
		try {
			const decision: unknown = apply(check, undefined, [claim]);
			if (
				(typeof decision === "object" && decision !== null) ||
				typeof decision === "function"
			) {
				isRivetAsyncResult(decision);
				return false;
			}
			occupied--;
			return decision === true;
		} catch {
			occupied--;
			return false;
		}
	};
}
function ownRecord(value: object, names: readonly string[]): void {
	if (
		types.isProxy(value) ||
		Array.isArray(value) ||
		(Object.getPrototypeOf(value) !== Object.prototype &&
			Object.getPrototypeOf(value) !== null) ||
		Reflect.ownKeys(value).length !== names.length
	)
		invalid();
	for (let i = 0; i < names.length; i++) {
		const key = names[i];
		if (!key) invalid();
		const field = Object.getOwnPropertyDescriptor(value, key);
		if (field?.enumerable !== true || !Object.hasOwn(field, "value")) invalid();
	}
}
export function isRivetKvRecordBinding(
	value: unknown,
): value is RivetKvRecordBinding {
	try {
		if (typeof value !== "object" || value === null || types.isProxy(value))
			return false;
		const verify = apply(weakGet, bindings, [value]);
		return typeof verify === "function" && verify() === true;
	} catch {
		return false;
	}
}
export function createRivetKvRecordBinding(
	options: RivetKvRecordOptions,
): RivetKvRecordBinding {
	if (typeof options !== "object" || options === null) return invalid();
	ownRecord(options, [
		"actorName",
		"resourceName",
		"graph",
		"storage",
		"transport",
		"maxInFlight",
		"timeoutMs",
		"verifyScope",
		"verifyKv",
	]);
	const {
		actorName,
		resourceName,
		graph,
		storage,
		transport: supplied,
		maxInFlight,
		timeoutMs,
		verifyScope,
		verifyKv,
	} = options;
	if (
		typeof actorName !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(actorName) ||
		!isRivetAsyncKvBinding(storage) ||
		storage.actorName === actorName ||
		typeof verifyScope !== "function" ||
		types.isProxy(verifyScope) ||
		typeof verifyKv !== "function" ||
		types.isProxy(verifyKv) ||
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 32 ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 300_000
	)
		return invalid();
	if (typeof supplied !== "object" || supplied === null) return invalid();
	ownRecord(supplied, [
		"actorName",
		"actorId",
		"actorKey",
		"semanticDigest",
		"fetch",
		"verifyTransport",
	]);
	const actorKey = supplied.actorKey;
	if (
		!Array.isArray(actorKey) ||
		types.isProxy(actorKey) ||
		Object.getPrototypeOf(actorKey) !== Array.prototype ||
		actorKey.length < 1 ||
		actorKey.length > 16 ||
		Reflect.ownKeys(actorKey).length !== actorKey.length + 1
	)
		return invalid();
	const key: string[] = [];
	for (let i = 0; i < actorKey.length; i++) {
		const field = Object.getOwnPropertyDescriptor(actorKey, String(i));
		if (
			field?.enumerable !== true ||
			!Object.hasOwn(field, "value") ||
			typeof field.value !== "string"
		)
			return invalid();
		appendBounded(key, field.value);
	}
	const transport = Object.freeze({
		...supplied,
		actorKey: Object.freeze(key),
	});
	compileBindleKvGrants(graph);
	const bindleName = graph.bindleName;
	if (
		transport.actorName !== storage.actorName ||
		transport.semanticDigest !== storage.semanticDigest ||
		graph.applicationName !== actorName
	)
		return invalid();
	const decideScope = boundedAuthority(verifyScope, maxInFlight);
	const decideKv = boundedAuthority(verifyKv, maxInFlight);
	const claim = Object.freeze({ httpActorName: actorName, storage, transport });
	const verify = () =>
		isRivetAsyncKvBinding(storage) &&
		decideScope(claim) &&
		isRivetAsyncKvBinding(storage);
	const port = createRivetAsyncKvClient(transport);
	const scoped = createBindleKvScope(graph, resourceName, port, {
		maxInFlight,
		timeoutMs,
		verify: (request) => verify() && decideKv(request) && verify(),
	});
	if (!verify())
		throw new AlchemyIacError(
			"RIVET_SOURCE_UNVERIFIED",
			"the host did not verify the key-value transport scope",
		);
	const binding = Object.freeze({
		actorName,
		bindleName,
		storage,
		grant: scoped.grant,
		store: scoped.store,
		wit: scoped.wit,
	});
	apply(weakSet, bindings, [binding, verify]);
	return binding;
}
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-object-parameters */
