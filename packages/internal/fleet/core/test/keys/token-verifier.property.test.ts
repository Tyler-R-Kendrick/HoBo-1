import {
	createHmac,
	generateKeyPairSync,
	type KeyObject,
	randomBytes,
	sign,
} from "node:crypto";
import type { JsonObject, JsonValue } from "@hobo/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	JWS_ALGORITHMS,
	type JwsAlgorithm,
	type JwsAlgorithms,
	verifyJwt,
} from "../../src/keys/index.js";
import { isJsonNumber } from "../../src/keys/json.js";

const ISSUER = "https://issuer.test";
const AUDIENCE = "https://audience.test";
const NOW_SECONDS = 1_900_000_000;
const RUNS = 3_000;

type PoolKey = Readonly<{
	natural: JwsAlgorithm | undefined;
	jwk: JsonObject;
	secret: KeyObject | Buffer;
}>;

function asymmetric(
	natural: JwsAlgorithm | undefined,
	pair: Readonly<{ publicKey: KeyObject; privateKey: KeyObject }>,
): PoolKey {
	return {
		natural,
		jwk: { ...pair.publicKey.export({ format: "jwk" }) },
		secret: pair.privateKey,
	};
}

const hmacSecret = randomBytes(32);
const POOL = {
	rsa: asymmetric("RS256", generateKeyPairSync("rsa", { modulusLength: 2048 })),
	otherRsa: asymmetric(
		"RS256",
		generateKeyPairSync("rsa", { modulusLength: 2048 }),
	),
	ec: asymmetric("ES256", generateKeyPairSync("ec", { namedCurve: "P-256" })),
	ecP384: asymmetric(
		undefined,
		generateKeyPairSync("ec", { namedCurve: "P-384" }),
	),
	ed: asymmetric("EdDSA", generateKeyPairSync("ed25519")),
	oct: {
		natural: "HS256",
		jwk: { kty: "oct", k: hmacSecret.toString("base64url") },
		secret: hmacSecret,
	},
} satisfies Record<string, PoolKey>;
type PoolName = keyof typeof POOL;
const POOL_NAMES: readonly PoolName[] = [
	"rsa",
	"otherRsa",
	"ec",
	"ecP384",
	"ed",
	"oct",
];

const HEADER_ALGORITHMS = [...JWS_ALGORITHMS, "none", "PS256", "ES384"];
const KIDS = ["a", "b", "c"];

type KeyEntry = Readonly<{
	pool: PoolName;
	kid: string | undefined;
	alg: string | undefined;
	use: string | undefined;
	keyOps: readonly string[] | undefined;
}>;

type Claim = JsonValue | undefined;
type Claims = Readonly<{
	iss: Claim;
	aud: Claim;
	exp: Claim;
	nbf: Claim;
	iat: Claim;
}>;

type Case = Readonly<{
	allowed: JwsAlgorithms;
	entries: readonly KeyEntry[];
	headerAlg: string;
	headerKid: string | undefined;
	signer: PoolName;
	claims: Claims;
	tampered: boolean;
}>;

function mostly<T>(
	valid: fc.Arbitrary<T>,
	other: fc.Arbitrary<T>,
): fc.Arbitrary<T> {
	return fc.oneof(
		{ arbitrary: valid, weight: 4 },
		{ arbitrary: other, weight: 1 },
	);
}

const keyEntry: fc.Arbitrary<KeyEntry> = fc.record({
	pool: fc.constantFrom(...POOL_NAMES),
	kid: mostly(fc.constantFrom(...KIDS), fc.constant(undefined)),
	alg: mostly(fc.constant(undefined), fc.constantFrom(...HEADER_ALGORITHMS)),
	use: mostly(fc.constantFrom(undefined, "sig"), fc.constant("enc")),
	keyOps: mostly(
		fc.constantFrom(undefined, ["verify"]),
		fc.constant(["encrypt"]),
	),
});

const claims: fc.Arbitrary<Claims> = fc.record({
	iss: mostly(
		fc.constant(ISSUER),
		fc.constantFrom(undefined, "https://other.test"),
	),
	aud: mostly(
		fc.constantFrom<JsonValue>(AUDIENCE, [AUDIENCE, "x"]),
		fc.constantFrom<JsonValue | undefined>(undefined, "x", ["x"]),
	),
	exp: mostly(
		fc.constant(NOW_SECONDS + 600),
		fc.constantFrom<JsonValue | undefined>(
			undefined,
			NOW_SECONDS,
			NOW_SECONDS - 1,
			"later",
		),
	),
	nbf: mostly(
		fc.constantFrom(undefined, NOW_SECONDS - 10, NOW_SECONDS),
		fc.constantFrom<JsonValue>(NOW_SECONDS + 600, "earlier"),
	),
	iat: mostly(
		fc.constantFrom(undefined, NOW_SECONDS - 5),
		fc.constantFrom<JsonValue>(NOW_SECONDS + 600, "earlier"),
	),
});

const allowed: fc.Arbitrary<JwsAlgorithms> = fc
	.subarray([...JWS_ALGORITHMS], { minLength: 1 })
	.map(([first = "RS256", ...rest]) => {
		const list: JwsAlgorithms = [first, ...rest];
		return list;
	});

const cases: fc.Arbitrary<Case> = fc
	.array(keyEntry, { minLength: 1, maxLength: 3 })
	.chain((entries) => {
		const intended = fc.constantFrom(...entries);
		return fc.record({
			allowed: mostly(fc.constant([...JWS_ALGORITHMS]), allowed).map(
				([first = "RS256", ...rest]) => {
					const list: JwsAlgorithms = [first, ...rest];
					return list;
				},
			),
			entries: fc.constant(entries),
			intended,
			headerAlg: fc.constantFrom(...HEADER_ALGORITHMS),
			headerKid: fc.constantFrom(...KIDS),
			signer: fc.constantFrom(...POOL_NAMES),
			naturalAlg: fc.boolean(),
			intendedKid: fc.integer({ min: 0, max: 4 }),
			intendedSigner: fc.integer({ min: 0, max: 4 }),
			claims,
			tampered: fc.integer({ min: 0, max: 6 }).map((n) => n === 0),
		});
	})
	.map((draw) => ({
		allowed: draw.allowed,
		entries: draw.entries,
		headerAlg:
			draw.naturalAlg && POOL[draw.intended.pool].natural !== undefined
				? (POOL[draw.intended.pool].natural ?? draw.headerAlg)
				: draw.headerAlg,
		headerKid: draw.intendedKid > 0 ? draw.intended.kid : draw.headerKid,
		signer: draw.intendedSigner > 0 ? draw.intended.pool : draw.signer,
		claims: draw.claims,
		tampered: draw.tampered,
	}));

function segment(value: JsonObject): string {
	return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function definedMembers(record: Readonly<Record<string, Claim>>): JsonObject {
	const out: JsonObject = {};
	for (const [name, value] of Object.entries(record))
		if (value !== undefined) out[name] = value;
	return out;
}

function signatureOf(
	algorithm: string,
	signer: PoolKey,
	input: Buffer,
): Buffer {
	const { secret } = signer;
	if (algorithm === "HS256")
		return createHmac(
			"sha256",
			Buffer.isBuffer(secret)
				? secret
				: Buffer.from(JSON.stringify(signer.jwk)),
		)
			.update(input)
			.digest();
	if (Buffer.isBuffer(secret) || algorithm !== signer.natural)
		return randomBytes(algorithm === "RS256" ? 256 : 64);
	if (algorithm === "RS256") return sign("RSA-SHA256", input, secret);
	if (algorithm === "ES256")
		return sign("sha256", input, { key: secret, dsaEncoding: "ieee-p1363" });
	return sign(null, input, secret);
}

function tokenOf(sample: Case): string {
	const header = definedMembers({
		alg: sample.headerAlg,
		kid: sample.headerKid,
		typ: "JWT",
	});
	const head = segment(header);
	const body = segment(definedMembers(sample.claims));
	const signature = signatureOf(
		sample.headerAlg,
		POOL[sample.signer],
		Buffer.from(`${head}.${body}`),
	).toString("base64url");
	const sent = sample.tampered
		? segment(definedMembers({ ...sample.claims, sub: "intruder" }))
		: body;
	return `${head}.${sent}.${signature}`;
}

function jwkOf(entry: KeyEntry): JsonObject {
	return definedMembers({
		...POOL[entry.pool].jwk,
		kid: entry.kid,
		alg: entry.alg,
		use: entry.use,
		key_ops: entry.keyOps === undefined ? undefined : [...entry.keyOps],
	});
}

function selectedEntry(sample: Case): KeyEntry | undefined {
	if (sample.headerKid === undefined) {
		const [only] = sample.entries;
		return sample.entries.length === 1 && only?.kid === undefined
			? only
			: undefined;
	}
	const matching = sample.entries.filter(
		(entry) => entry.kid === sample.headerKid,
	);
	return matching.length === 1 ? matching[0] : undefined;
}

function keyBindsTo(entry: KeyEntry, algorithm: string): boolean {
	const natural = POOL[entry.pool].natural;
	return (
		natural === algorithm &&
		(entry.alg === undefined || entry.alg === natural) &&
		(entry.use === undefined || entry.use === "sig") &&
		(entry.keyOps === undefined || entry.keyOps.includes("verify"))
	);
}

function claimsHold(sample: Claims): boolean {
	const { iss, aud, exp, nbf } = sample;
	const audiences = Array.isArray(aud) ? aud : [aud];
	return (
		iss === ISSUER &&
		audiences.includes(AUDIENCE) &&
		isJsonNumber(exp) &&
		NOW_SECONDS < exp &&
		(nbf === undefined || (isJsonNumber(nbf) && nbf <= NOW_SECONDS))
	);
}

function expectedAccepted(sample: Case): boolean {
	const entry = selectedEntry(sample);
	return (
		sample.allowed.some((algorithm) => algorithm === sample.headerAlg) &&
		entry !== undefined &&
		keyBindsTo(entry, sample.headerAlg) &&
		entry.pool === sample.signer &&
		!sample.tampered &&
		claimsHold(sample.claims)
	);
}

describe("verifyJwt", () => {
	it("accepts exactly the tokens an allowed, bound key signed with valid claims", () => {
		fc.assert(
			fc.property(cases, (sample) => {
				const verified = verifyJwt(
					tokenOf(sample),
					{ keys: sample.entries.map(jwkOf) },
					{
						algorithms: sample.allowed,
						issuer: ISSUER,
						audience: AUDIENCE,
						now: () => NOW_SECONDS * 1000,
					},
				);
				expect(verified.ok).toBe(expectedAccepted(sample));
			}),
			{ numRuns: RUNS },
		);
	});

	it("refuses an HS256 token keyed with the RSA public key the set publishes", () => {
		const sample: Case = {
			allowed: ["RS256", "HS256"],
			entries: [
				{
					pool: "rsa",
					kid: "a",
					alg: undefined,
					use: "sig",
					keyOps: undefined,
				},
			],
			headerAlg: "HS256",
			headerKid: "a",
			signer: "rsa",
			claims: {
				iss: ISSUER,
				aud: AUDIENCE,
				exp: NOW_SECONDS + 600,
				nbf: undefined,
				iat: undefined,
			},
			tampered: false,
		};
		const verified = verifyJwt(
			tokenOf(sample),
			{ keys: sample.entries.map(jwkOf) },
			{
				algorithms: sample.allowed,
				issuer: ISSUER,
				audience: AUDIENCE,
				now: () => NOW_SECONDS * 1000,
			},
		);
		expect(verified).toEqual({
			ok: false,
			error: {
				code: "unauthenticated",
				message: "the token algorithm does not match the key",
				detail: { reason: "key" },
			},
		});
	});
});
