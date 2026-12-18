/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-object-parameters */
import { types } from "node:util";
import { acceptSynchronousTrue } from "@hobo/iac-alchemy-contracts/synchronous-result";
import * as Effect from "effect/Effect";
import {
	type AlchemySourceClaim,
	type AlchemySourceResource,
	alchemySourceFor,
} from "./source-fence.js";

export interface AlchemyRuntimeEffectClaim {
	readonly source: AlchemySourceClaim;
	readonly path: readonly string[];
	readonly fingerprint: string;
	readonly effect: object;
}
export interface AlchemyRuntimeEffectProof {
	readonly fingerprint: string;
	readonly verify: (claim: AlchemyRuntimeEffectClaim) => boolean;
}
export interface CapturedAlchemyRuntimeEffect {
	readonly claim: AlchemyRuntimeEffectClaim;
	readonly verify: () => boolean;
}
const effects = new WeakMap<object, readonly CapturedAlchemyRuntimeEffect[]>();
const weakGet = WeakMap.prototype.get;
const weakSet = WeakMap.prototype.set;
const apply = Reflect.apply;
const isProxy = types.isProxy;
const descriptor = Object.getOwnPropertyDescriptor;
const ownKeys = Reflect.ownKeys;
const hasOwn = Object.hasOwn;
const freeze = Object.freeze;
const defineProperty = Object.defineProperty;
const create = Object.create;
const nativeString = String;
const isArray = Array.isArray;
const arrayPrototype = Array.prototype;
const prototype = Object.getPrototypeOf;
const isEffect = Effect.isEffect;
const regexpExec = RegExp.prototype.exec;
function append<Value>(values: Value[], value: Value): void {
	const field: PropertyDescriptor = create(null);
	field.value = value;
	field.enumerable = true;
	field.configurable = true;
	field.writable = true;
	defineProperty(values, nativeString(values.length), freeze(field));
}
function own(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null || isProxy(value))
		return undefined;
	const field = descriptor(value, key);
	return field && hasOwn(field, "value") && field.enumerable
		? field.value
		: undefined;
}
function at(resource: AlchemySourceResource, path: readonly string[]): unknown {
	// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion
	let value: unknown = (resource as AlchemySourceResource & { Props: unknown })
		.Props;
	for (let index = 0; index < path.length; index++) {
		const key = path[index];
		if (key === undefined) return undefined;
		value = own(value, key);
	}
	return value;
}
export function registerAlchemyRuntimeEffect(
	resource: AlchemySourceResource,
	path: readonly string[],
	proof: AlchemyRuntimeEffectProof,
): void {
	const source = alchemySourceFor(resource);
	if (
		!source ||
		!isArray(path) ||
		isProxy(path) ||
		prototype(path) !== arrayPrototype ||
		path.length < 1 ||
		path.length > 8 ||
		ownKeys(path).length !== path.length + 1 ||
		typeof proof !== "object" ||
		proof === null ||
		isProxy(proof)
	)
		throw new TypeError("alchemy_runtime_effect.invalid");
	const captured: string[] = [];
	for (let index = 0; index < path.length; index++) {
		const part = own(path, nativeString(index));
		if (
			typeof part !== "string" ||
			part.length < 1 ||
			part.length > 200 ||
			apply(regexpExec, /[\p{Cc}]/u, [part]) !== null
		)
			throw new TypeError("alchemy_runtime_effect.invalid");
		append(captured, part);
	}
	const fingerprint = own(proof, "fingerprint");
	const verify = own(proof, "verify");
	let value: object;
	try {
		const candidate = at(resource, captured);
		if (
			typeof candidate !== "object" ||
			candidate === null ||
			isProxy(candidate) ||
			!isEffect(candidate)
		)
			throw new TypeError("alchemy_runtime_effect.invalid");
		value = candidate;
	} catch {
		throw new TypeError("alchemy_runtime_effect.invalid");
	}
	if (
		typeof fingerprint !== "string" ||
		apply(regexpExec, /^sha256:[a-f0-9]{64}$/u, [fingerprint]) === null ||
		typeof verify !== "function" ||
		isProxy(verify)
	)
		throw new TypeError("alchemy_runtime_effect.invalid");
	const previous: readonly CapturedAlchemyRuntimeEffect[] =
		apply(weakGet, effects, [resource]) ?? [];
	let duplicate = previous.length >= 64;
	for (let index = 0; index < previous.length; index++) {
		const entry = previous[index];
		if (entry === undefined)
			throw new TypeError("alchemy_runtime_effect.invalid");
		let samePath = entry.claim.path.length === captured.length;
		for (let part = 0; part < captured.length; part++)
			if (entry.claim.path[part] !== captured[part]) samePath = false;
		if (entry.claim.effect === value || samePath) duplicate = true;
	}
	if (duplicate) throw new TypeError("alchemy_runtime_effect.duplicate");
	const claim: AlchemyRuntimeEffectClaim = freeze({
		source: source.claim,
		path: freeze(captured),
		fingerprint,
		effect: value,
	});
	const check = () => {
		try {
			return (
				alchemySourceFor(resource) === source &&
				at(resource, claim.path) === value &&
				acceptSynchronousTrue(verify(claim)) &&
				alchemySourceFor(resource) === source &&
				at(resource, claim.path) === value
			);
		} catch {
			return false;
		}
	};
	if (!check()) throw new TypeError("alchemy_runtime_effect.unverified");
	const updated: CapturedAlchemyRuntimeEffect[] = [];
	for (let index = 0; index < previous.length; index++) {
		const entry = previous[index];
		if (entry === undefined)
			throw new TypeError("alchemy_runtime_effect.invalid");
		append(updated, entry);
	}
	append(updated, freeze({ claim, verify: check }));
	apply(weakSet, effects, [resource, freeze(updated)]);
}
export function alchemyRuntimeEffectsFor(
	resource: AlchemySourceResource,
): readonly CapturedAlchemyRuntimeEffect[] {
	return apply(weakGet, effects, [resource]) ?? [];
}
