/**
 * Codec for the published `/.well-known/capability-manifest/*` documents.
 *
 * Eight provider packages each carried their own byte-identical copy of this:
 * the same canonical-JSON writer, the same digest walk, and in four cases the
 * same parser. They belong here because the schema ids below are *platform*
 * contract, not any one provider's concern — a provider that spells
 * `hobo.capabilities/v1` differently is broken, not customised.
 *
 * `canonicalJson` was moved verbatim and must stay that way: its output is what
 * every digest is computed over, so a "tidier" rewrite that reorders a key or
 * drops the trailing newline changes every digest silently.
 *
 * `stableDigest` was **not** kept as-is, and the reasoning is worth recording
 * because the previous comment here argued the opposite. It used to be a 32-bit
 * FNV-ish walk emitting `fnv:` + 8 hex digits, described as "not a security
 * primitive". That description was accurate and that was the problem: these
 * documents are fetched from a **provider-controlled origin**, so a
 * document-integrity reference an attacker can collide by brute force in
 * milliseconds is not integrity, it is a typo detector. Three runner packages
 * had already reached the same conclusion independently and used SHA-256.
 *
 */

import { createHash } from "node:crypto";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "../json.js";

export const MANIFEST_SCHEMA = "hobo.capability-manifest/v1";
export const CAPABILITIES_SCHEMA = "hobo.capabilities/v1";
export const AUTH_SCHEMA = "hobo.provider-auth/v1";
export const COST_SCHEMA = "hobo.cost/v1";
export const MANIFEST_INDEX_SCHEMA = "hobo.capability-manifest-index/v1";

export const MANIFEST_PATHS = Object.freeze({
	index: "/.well-known/capability-manifest/index.json",
	capabilities: "/.well-known/capability-manifest/capabilities.json",
	auth: "/.well-known/capability-manifest/auth.json",
	cost: "/.well-known/capability-manifest/cost.json",
} as const);

export function canonicalJson(value: JsonValue | undefined): string {
	return `${JSON.stringify(sortKeys(value), null, 2)}\n`;
}

export function sortKeys<T>(value: T): T {
	if (Array.isArray(value)) {
		return value.map((item) => sortKeys(item)) as T;
	}
	if (value && isJsonObject(value)) {
		return Object.fromEntries(
			Object.entries(value as JsonObject)
				.sort(([left], [right]) => left.localeCompare(right))
				.map(([key, child]) => [key, sortKeys(child)]),
		) as T;
	}
	return value;
}

export function stableDigest(value: JsonValue | undefined): string {
	return `sha256:${createHash("sha256")
		.update(JSON.stringify(sortKeys(value)))
		.digest("hex")}`;
}

export function digestRef(seed: string): string {
	return stableDigest({ seed });
}

export interface ProviderTerms {
	readonly url: string;
	readonly reviewedOn: string;
}

export function parseProviderTerms(
	value: JsonValue | undefined,
): ProviderTerms | undefined {
	if (!isJsonObject(value)) return undefined;
	const { url, reviewedOn } = value;
	if (!isJsonString(url) || !/^https:\/\/[^\s]+$/u.test(url)) return undefined;
	const parsed = URL.parse(url);
	if (!parsed?.hostname || parsed.username || parsed.password) return undefined;
	if (!isJsonString(reviewedOn) || !/^\d{4}-\d{2}-\d{2}$/u.test(reviewedOn))
		return undefined;
	const date = new Date(`${reviewedOn}T00:00:00.000Z`);
	if (
		!Number.isFinite(date.getTime()) ||
		date.toISOString().slice(0, 10) !== reviewedOn
	)
		return undefined;
	return Object.freeze({ url: parsed.href, reviewedOn });
}

export interface PublishedManifestParseResult {
	ok: boolean;
	errors: string[];
	index: JsonObject;
	capabilities: JsonObject;
	auth: JsonObject;
	cost: JsonObject;
	terms?: ProviderTerms;
}

/**
 * Parse-don't-validate boundary: untrusted well-known manifest documents become
 * a parsed derived type or structured errors — no broad DTO checks downstream.
 *
 * The two auth checks are the load-bearing ones. A manifest is fetched from a
 * provider-controlled origin, so `staticKey`/`clientSecret` appearing at all
 * means either the provider is publishing a credential or something upstream
 * rewrote the document; both are refusals, not warnings.
 */
export function parsePublishedManifest(
	documents: Readonly<Record<string, string>>,
): PublishedManifestParseResult {
	const index = JSON.parse(documents[MANIFEST_PATHS.index] ?? "{}");
	const capabilities = JSON.parse(
		documents[MANIFEST_PATHS.capabilities] ?? "{}",
	);
	const auth = JSON.parse(documents[MANIFEST_PATHS.auth] ?? "{}");
	const cost = JSON.parse(documents[MANIFEST_PATHS.cost] ?? "{}");
	const errors: string[] = [];

	if (index.manifestSchema !== MANIFEST_SCHEMA) {
		errors.push(`index.manifestSchema must be ${MANIFEST_SCHEMA}`);
	}
	if (auth.schema !== AUTH_SCHEMA) {
		errors.push(`auth.schema must be ${AUTH_SCHEMA}`);
	}
	if (cost.schema !== COST_SCHEMA) {
		errors.push(`cost.schema must be ${COST_SCHEMA}`);
	}
	if ("staticKey" in auth || "clientSecret" in auth) {
		errors.push("auth must not publish static secrets");
	}
	if (auth.staticSecrets !== false) {
		errors.push("auth.staticSecrets must be false (keyless federation only)");
	}
	if (
		!Array.isArray(capabilities.capabilities) ||
		capabilities.capabilities.length === 0
	) {
		errors.push("capabilities.capabilities must be non-empty");
	}

	const terms = parseProviderTerms(capabilities.terms);
	if (capabilities.terms !== undefined && terms === undefined)
		errors.push(
			"capabilities.terms must contain an HTTPS URL and a calendar date",
		);
	return {
		ok: errors.length === 0,
		errors,
		index,
		capabilities,
		auth,
		cost,
		...(terms === undefined ? undefined : { terms }),
	};
}
