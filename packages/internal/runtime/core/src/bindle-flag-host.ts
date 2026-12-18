import { Buffer } from "node:buffer";
import { types } from "node:util";
import type * as Wit from "@hobo/runtime-wit/feature-flag";
import {
	type AsyncComponentLifecycle,
	registerAsyncComponentHost,
	startAsyncComponent,
} from "./bindle-async-component.js";
import {
	type BindleFlagGrant,
	type BindleResourceGraph,
	compileBindleFlagGrants,
} from "./bindle-flag-grants.js";
import { synchronousResult } from "./synchronous-result.js";

export type AsyncFlagWitHost = Pick<typeof Wit, "evaluateBoolean">;
export const BINDLE_FLAG_WIT_INTERFACE = "hobo:feature-flag/evaluation@0.1.0";
const flagAlias = "hobo:feature-flag/evaluation";
export type BindleFlagAsyncImports = Readonly<{
	readonly [BINDLE_FLAG_WIT_INTERFACE]: AsyncFlagWitHost;
	readonly [flagAlias]: AsyncFlagWitHost;
}>;
export interface BindleFlagAsyncComponent<T> {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (imports: BindleFlagAsyncImports) => T | Promise<T>;
}
export interface BindleFlagClaim {
	readonly bindleName: string;
	readonly applicationName: string;
	readonly grant: BindleFlagGrant;
	readonly port: AsyncFlagWitHost;
	readonly phase: "dispatch" | "disclose";
}
export interface BindleFlagScope {
	readonly grant: BindleFlagGrant;
	readonly wit: AsyncFlagWitHost;
	readonly revoke: () => void;
}

const apply = Reflect.apply;
const descriptor = Object.getOwnPropertyDescriptor;
const hasOwn = Object.hasOwn;
const getPrototype = Object.getPrototypeOf;
const promiseThen = Promise.prototype.then;
const nativePromise = Promise;
const promiseSpecies = descriptor(nativePromise, Symbol.species)?.get;
const now = performance.now.bind(performance);
const deny = (code: Wit.DenialCode): Wit.BooleanOutcome => ({
	tag: "denied",
	val: code,
});

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof */
function own(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null || types.isProxy(value))
		return undefined;
	const field = descriptor(value, key);
	return field && hasOwn(field, "value") && field.enumerable
		? field.value
		: undefined;
}
function bounded(value: unknown, maximum: number): value is string {
	return (
		typeof value === "string" &&
		value.length <= maximum &&
		Buffer.byteLength(value, "utf8") <= maximum &&
		!/[\uD800-\uDFFF]/u.test(value)
	);
}
function requestOf(input: unknown): Wit.BooleanRequest | undefined {
	const fallback = own(input, "fallback");
	const context = own(input, "context");
	const target = own(context, "targetingKey");
	const attributes = own(context, "attributes");
	if (
		typeof fallback !== "boolean" ||
		(target !== undefined && target !== null && !bounded(target, 256)) ||
		!Array.isArray(attributes) ||
		types.isProxy(attributes) ||
		getPrototype(attributes) !== Array.prototype ||
		attributes.length > 32 ||
		Reflect.ownKeys(attributes).length !== attributes.length + 1
	)
		return undefined;
	const entries: Wit.Attribute[] = [];
	const keys = new Set<string>();
	let size = 0;
	for (let index = 0; index < attributes.length; index++) {
		const attribute = own(attributes, String(index));
		const key = own(attribute, "key");
		const value = own(attribute, "value");
		if (
			!bounded(key, 128) ||
			key.length === 0 ||
			!bounded(value, 256) ||
			keys.has(key)
		)
			return undefined;
		keys.add(key);
		size += Buffer.byteLength(key, "utf8") + Buffer.byteLength(value, "utf8");
		if (size > 8192) return undefined;
		entries.push(Object.freeze({ key, value }));
	}
	const normalizedContext: Wit.EvaluationContext = {
		attributes: Object.freeze(entries) as Wit.Attribute[],
	};
	if (target !== undefined && target !== null)
		normalizedContext.targetingKey = target;
	return Object.freeze({ fallback, context: Object.freeze(normalizedContext) });
}
function resultOf(input: unknown, fallback: boolean): Wit.BooleanOutcome {
	const tag = own(input, "tag");
	const value = own(input, "val");
	if (tag === "denied") {
		if (
			value === "invalid-argument" ||
			value === "forbidden" ||
			value === "capacity-exhausted" ||
			value === "unavailable"
		)
			return deny(value);
		return deny("unavailable");
	}
	if (tag !== "evaluated" && tag !== "fallback") return deny("unavailable");
	const result = own(value, "value");
	const variant = own(value, "variant");
	const reason = own(value, "reason");
	const errorCode = own(value, "errorCode");
	const revision = own(value, "revision");
	if (
		typeof result !== "boolean" ||
		(tag === "fallback" && result !== fallback) ||
		(variant !== undefined && !bounded(variant, 256)) ||
		(reason !== undefined && !bounded(reason, 256)) ||
		(errorCode !== undefined && !bounded(errorCode, 256)) ||
		(revision !== undefined && !bounded(revision, 256))
	)
		return deny("unavailable");
	const evaluation: Wit.BooleanEvaluation = { value: result };
	if (variant !== undefined) evaluation.variant = variant;
	if (reason !== undefined) evaluation.reason = reason;
	if (errorCode !== undefined) evaluation.errorCode = errorCode;
	if (revision !== undefined) evaluation.revision = revision;
	return { tag, val: Object.freeze(evaluation) };
}
function observablePromise(value: unknown): value is Promise<unknown> {
	if (!types.isPromise(value) || types.isProxy(value)) return false;
	try {
		const constructorField = descriptor(Promise.prototype, "constructor");
		const species = descriptor(nativePromise, Symbol.species);
		return (
			getPrototype(value) === Promise.prototype &&
			descriptor(value, "constructor") === undefined &&
			constructorField !== undefined &&
			hasOwn(constructorField, "value") &&
			constructorField.value === nativePromise &&
			species !== undefined &&
			hasOwn(species, "get") &&
			promiseSpecies !== undefined &&
			species.get === promiseSpecies
		);
	} catch {
		return false;
	}
}

export function createBindleFlagScope(
	graph: BindleResourceGraph,
	resourceName: string,
	port: AsyncFlagWitHost,
	options: {
		readonly maxInFlight: number;
		readonly timeoutMs: number;
		readonly verify: (claim: BindleFlagClaim) => boolean;
	},
): BindleFlagScope {
	const grants = compileBindleFlagGrants(graph);
	let grant: BindleFlagGrant | undefined;
	for (const item of grants)
		if (item.resourceName === resourceName) grant = item;
	const verify = own(options, "verify");
	const maximum = own(options, "maxInFlight");
	const timeout = own(options, "timeoutMs");
	const evaluate = own(port, "evaluateBoolean");
	if (
		!grant ||
		typeof verify !== "function" ||
		types.isProxy(verify) ||
		typeof evaluate !== "function" ||
		types.isProxy(evaluate) ||
		typeof maximum !== "number" ||
		!Number.isSafeInteger(maximum) ||
		maximum < 1 ||
		maximum > 1000 ||
		typeof timeout !== "number" ||
		!Number.isSafeInteger(timeout) ||
		timeout < 1 ||
		timeout > 300000
	)
		throw new TypeError("bindle_flag.invalid_binding");
	let active = true;
	let inFlight = 0;
	const lifecycle: AsyncComponentLifecycle = {
		available: () => active,
		occupied: () => inFlight !== 0,
		fail: () => {
			active = false;
		},
		starting: false,
		unresolved: false,
		deadline: 0,
	};
	const capturedGrant = grant;
	const bindleName = graph.bindleName;
	const applicationName = graph.applicationName;
	const wit: AsyncFlagWitHost = Object.freeze({
		evaluateBoolean(input) {
			const request = requestOf(input);
			if (!request) return Promise.resolve(deny("invalid-argument"));
			let canEvaluate = false;
			for (const operation of capturedGrant.allow)
				if (operation === "eval") canEvaluate = true;
			if (!active || !canEvaluate) return Promise.resolve(deny("forbidden"));
			if (inFlight >= maximum)
				return Promise.resolve(deny("capacity-exhausted"));
			inFlight++;
			let quarantined = false;
			const release = () => {
				if (!quarantined) inFlight--;
			};
			const deadline = now() + timeout;
			const permitted = (phase: BindleFlagClaim["phase"]) => {
				try {
					const result = apply(verify, undefined, [
						Object.freeze({
							bindleName,
							applicationName,
							grant: capturedGrant,
							port,
							phase,
						}),
					]);
					if (typeof result === "object" && result !== null) {
						synchronousResult(result);
						quarantined = true;
					}
					return (
						result === true &&
						active &&
						now() < deadline &&
						(!lifecycle.starting || now() < lifecycle.deadline)
					);
				} catch {
					return false;
				}
			};
			if (!permitted("dispatch")) {
				release();
				return Promise.resolve(
					deny(now() >= deadline ? "unavailable" : "forbidden"),
				);
			}
			return new Promise<Wit.BooleanOutcome>((resolve) => {
				let responded = false;
				const finish = (result: Wit.BooleanOutcome) => {
					if (!responded) {
						responded = true;
						resolve(result);
					}
				};
				let timer: ReturnType<typeof setTimeout>;
				try {
					timer = setTimeout(
						() => finish(deny("unavailable")),
						Math.max(0, deadline - now()),
					);
				} catch {
					release();
					finish(deny("unavailable"));
					return;
				}
				if (responded || now() >= deadline) {
					clearTimeout(timer);
					release();
					finish(deny("unavailable"));
					return;
				}
				let pending: unknown;
				try {
					pending = apply(evaluate, port, [request]);
				} catch {
					clearTimeout(timer);
					quarantined = true;
					finish(deny("unavailable"));
					return;
				}
				if (!observablePromise(pending)) {
					clearTimeout(timer);
					quarantined = true;
					finish(deny("unavailable"));
					return;
				}
				try {
					apply(promiseThen, pending, [
						(result: unknown) => {
							clearTimeout(timer);
							if (responded) {
								release();
								return;
							}
							if (now() >= deadline || !permitted("disclose")) {
								release();
								finish(deny("unavailable"));
								return;
							}
							const outcome = resultOf(result, request.fallback);
							release();
							finish(outcome);
						},
						() => {
							clearTimeout(timer);
							release();
							finish(deny("unavailable"));
						},
					]);
				} catch {
					clearTimeout(timer);
					quarantined = true;
					finish(deny("unavailable"));
				}
			});
		},
	});
	registerAsyncComponentHost(wit, lifecycle);
	return Object.freeze({
		grant,
		wit,
		revoke() {
			active = false;
		},
	});
}

export async function instantiateBindleFlagAsync<T>(
	host: AsyncFlagWitHost,
	options: {
		readonly component: BindleFlagAsyncComponent<T>;
		readonly verify: (
			component: BindleFlagAsyncComponent<T>,
			host: AsyncFlagWitHost,
		) => boolean;
		readonly timeoutMs?: number;
	},
) {
	return startAsyncComponent(host, options, {
		interfaceName: BINDLE_FLAG_WIT_INTERFACE,
		alias: flagAlias,
		errorPrefix: "bindle_flag",
	});
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof */
