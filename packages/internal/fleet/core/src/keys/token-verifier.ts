import {
	createHmac,
	createPublicKey,
	type KeyObject,
	timingSafeEqual,
	verify,
} from "node:crypto";
import type { JsonObject, JsonValue } from "@hobo/core";
import type { Clock, Outcome } from "../ports.js";
import { jsonOf } from "./jose.js";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "./json.js";

export const JWS_ALGORITHMS = ["RS256", "ES256", "EdDSA", "HS256"] as const;
export type JwsAlgorithm = (typeof JWS_ALGORITHMS)[number];
export type JwsAlgorithms = readonly [JwsAlgorithm, ...JwsAlgorithm[]];

export type JsonWebKeySet = Readonly<{ keys: readonly JsonObject[] }>;

export type JwsPolicy = Readonly<{
	algorithms: JwsAlgorithms;
	maxTokenBytes?: number;
}>;

export type JwtPolicy = JwsPolicy &
	Readonly<{
		issuer: string | readonly string[];
		audience: string;
		now: Clock;
		skewSeconds?: number;
		requireNotBefore?: boolean;
	}>;

export type VerifiedJws = Readonly<{
	algorithm: JwsAlgorithm;
	kid: string | undefined;
	header: JsonObject;
	payload: JsonObject;
}>;

export type VerifiedJwt = VerifiedJws &
	Readonly<{
		issuer: string;
		expiresAtSeconds: number;
	}>;

type BoundKey = Readonly<{
	kid: string | undefined;
	algorithm: JwsAlgorithm;
	material: KeyObject | Buffer;
}>;

const DEFAULT_MAX_TOKEN_BYTES = 16 * 1024;
const SEGMENT = /^[A-Za-z0-9_-]+$/u;
const ASYMMETRIC_PRIVATE_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "oth"];
const MIN_RSA_MODULUS_BITS = 2048;
const MIN_HMAC_SECRET_BYTES = 32;

function signatureBytesOf(algorithm: JwsAlgorithm): number | undefined {
	if (algorithm === "HS256") return 32;
	return algorithm === "RS256" ? undefined : 64;
}

export const TOKEN_REFUSAL_REASONS = [
	"malformed",
	"algorithm",
	"kid",
	"key",
	"signature",
	"issuer",
	"audience",
	"expired",
	"premature",
] as const;
export type TokenRefusalReason = (typeof TOKEN_REFUSAL_REASONS)[number];

function refused<T>(reason: TokenRefusalReason, message: string): Outcome<T> {
	return {
		ok: false,
		error: { code: "unauthenticated", message, detail: { reason } },
	};
}

function algorithmOfKeyType(json: JsonObject): JwsAlgorithm | undefined {
	if (json.kty === "RSA") return "RS256";
	if (json.kty === "EC" && json.crv === "P-256") return "ES256";
	if (json.kty === "OKP" && json.crv === "Ed25519") return "EdDSA";
	if (json.kty === "oct") return "HS256";
	return undefined;
}

function servesSignatures(json: JsonObject): boolean {
	if (json.use !== undefined && json.use !== "sig") return false;
	const operations = json.key_ops;
	if (operations === undefined) return true;
	return isJsonArray(operations) && operations.includes("verify");
}

function materialOf(
	json: JsonObject,
	algorithm: JwsAlgorithm,
): KeyObject | Buffer | undefined {
	if (algorithm === "HS256") {
		const secret = json.k;
		if (!isJsonString(secret) || !SEGMENT.test(secret)) return undefined;
		const bytes = Buffer.from(secret, "base64url");
		return bytes.length >= MIN_HMAC_SECRET_BYTES ? bytes : undefined;
	}
	if (ASYMMETRIC_PRIVATE_MEMBERS.some((member) => json[member] !== undefined))
		return undefined;
	try {
		const key = createPublicKey({ key: { ...json }, format: "jwk" });
		if (
			algorithm === "RS256" &&
			(key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_MODULUS_BITS
		)
			return undefined;
		return key;
	} catch {
		return undefined;
	}
}

function bindKey(json: JsonObject): BoundKey | undefined {
	const algorithm = algorithmOfKeyType(json);
	if (algorithm === undefined || !servesSignatures(json)) return undefined;
	if (json.alg !== undefined && json.alg !== algorithm) return undefined;
	if (json.kid !== undefined && !isJsonString(json.kid)) return undefined;
	const material = materialOf(json, algorithm);
	if (material === undefined) return undefined;
	return { kid: json.kid, algorithm, material };
}

function signatureVerifies(
	key: BoundKey,
	signingInput: Buffer,
	signature: Buffer,
): boolean {
	const expectedLength = signatureBytesOf(key.algorithm);
	if (expectedLength !== undefined && signature.length !== expectedLength)
		return false;
	try {
		if (Buffer.isBuffer(key.material)) {
			const expected = createHmac("sha256", key.material)
				.update(signingInput)
				.digest();
			return timingSafeEqual(expected, signature);
		}
		if (key.algorithm === "RS256")
			return verify("RSA-SHA256", signingInput, key.material, signature);
		if (key.algorithm === "ES256")
			return verify(
				"sha256",
				signingInput,
				{ key: key.material, dsaEncoding: "ieee-p1363" },
				signature,
			);
		return verify(null, signingInput, key.material, signature);
	} catch {
		return false;
	}
}

function decodeSegment(segment: string): JsonValue | undefined {
	return jsonOf(Buffer.from(segment, "base64url").toString("utf8"));
}

function allowedAlgorithm(
	value: JsonValue | undefined,
	allowed: JwsAlgorithms,
): JwsAlgorithm | undefined {
	return allowed.find((algorithm) => algorithm === value);
}

function selectKey(
	keys: JsonWebKeySet,
	kid: JsonValue | undefined,
): Outcome<JsonObject> {
	if (kid === undefined) {
		const [only] = keys.keys;
		if (keys.keys.length !== 1 || only === undefined)
			return refused(
				"kid",
				"the token names no kid and the key set is not one key",
			);
		if (only.kid !== undefined)
			return refused("kid", "the token names no kid but the key has one");
		return { ok: true, value: only };
	}
	if (!isJsonString(kid) || kid.length === 0)
		return refused("kid", "the token kid is not text");
	const matching = keys.keys.filter((key) => key.kid === kid);
	const [match] = matching;
	if (match === undefined)
		return refused("kid", "the token kid is not in the key set");
	if (matching.length > 1)
		return refused("kid", "the token kid names several keys");
	return { ok: true, value: match };
}

export function verifyJws(
	token: string,
	keys: JsonWebKeySet,
	policy: JwsPolicy,
): Outcome<VerifiedJws> {
	if (token.length > (policy.maxTokenBytes ?? DEFAULT_MAX_TOKEN_BYTES))
		return refused("malformed", "the token is too large");
	const segments = token.split(".");
	const [head = "", body = "", signature = ""] = segments;
	if (
		segments.length !== 3 ||
		![head, body, signature].every((part) => SEGMENT.test(part))
	)
		return refused("malformed", "the token is not a compact JWS");
	const header = decodeSegment(head);
	const payload = decodeSegment(body);
	if (!isJsonObject(header) || !isJsonObject(payload))
		return refused("malformed", "the token does not decode");
	if (header.crit !== undefined)
		return refused("malformed", "the token names critical header parameters");
	const algorithm = allowedAlgorithm(header.alg, policy.algorithms);
	if (algorithm === undefined)
		return refused("algorithm", "the token algorithm is not allowed");
	const selected = selectKey(keys, header.kid);
	if (!selected.ok) return selected;
	const key = bindKey(selected.value);
	if (key === undefined)
		return refused(
			"key",
			"the key is not a signing key for a supported algorithm",
		);
	if (key.algorithm !== algorithm)
		return refused("key", "the token algorithm does not match the key");
	if (
		!signatureVerifies(
			key,
			Buffer.from(`${head}.${body}`),
			Buffer.from(signature, "base64url"),
		)
	)
		return refused("signature", "the token signature does not verify");
	return {
		ok: true,
		value: Object.freeze({ algorithm, kid: key.kid, header, payload }),
	};
}

function audiencesOf(value: JsonValue | undefined): readonly string[] {
	if (isJsonString(value)) return [value];
	if (isJsonArray(value)) return value.filter((entry) => isJsonString(entry));
	return [];
}

export function verifyJwt(
	token: string,
	keys: JsonWebKeySet,
	policy: JwtPolicy,
): Outcome<VerifiedJwt> {
	const verified = verifyJws(token, keys, policy);
	if (!verified.ok) return verified;
	const claims = verified.value.payload;
	const issuers: readonly string[] = isJsonString(policy.issuer)
		? [policy.issuer]
		: policy.issuer;
	const issuer = claims.iss;
	if (!isJsonString(issuer) || !issuers.includes(issuer))
		return refused("issuer", "the token has another issuer");
	if (!audiencesOf(claims.aud).includes(policy.audience))
		return refused("audience", `the token is not for ${policy.audience}`);
	const skew = policy.skewSeconds ?? 0;
	const nowSeconds = policy.now() / 1000;
	const { exp, nbf } = claims;
	if (!isJsonNumber(exp) || !Number.isFinite(exp))
		return refused("expired", "the token has no exp");
	if (nowSeconds >= exp + skew)
		return refused("expired", "the token has expired");
	if (nbf === undefined && policy.requireNotBefore === true)
		return refused("premature", "the token has no nbf");
	if (nbf !== undefined && (!isJsonNumber(nbf) || nbf - skew > nowSeconds))
		return refused("premature", "the token is not yet valid");
	return {
		ok: true,
		value: Object.freeze({
			...verified.value,
			issuer,
			expiresAtSeconds: exp,
		}),
	};
}
