import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { isAbsolute } from "node:path";
import type { CredentialResolver } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { canonicalJson } from "@hobo/cd-core/boundary";
import { z } from "zod";
import { type JsonValue, parseJsonValue } from "./json.js";
import { createTrustRootVerifier, SIGNATURE_PREFIX } from "./trust-root.js";

const positive = z.number().int().positive().safe();
const publicKey = z.string().max(512).startsWith("-----BEGIN PUBLIC KEY-----");
const credential = z.string().regex(/^owner:\/\/[a-zA-Z0-9_-]+$/u);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/u);
const root = z.strictObject({
	generation: positive,
	threshold: positive.max(16),
	keys: z.array(publicKey).min(1).max(16),
	expiresAt: positive,
});
const platformSigner = z.string().regex(/^[\x21-\x7e]{1,256}$/u);
export const readerPolicy = z.strictObject({
	channel: name,
	platformSigner,
	additionalKeys: z.array(publicKey).max(15).default([]),
	threshold: positive.max(16).default(1),
	rootExpiresAt: positive,
});
export const publisherPolicy = readerPolicy.extend({
	stateRoot: z.string().refine(isAbsolute),
	expectedSequence: z.number().int().min(0).safe(),
	expiresAt: positive,
	operationId: name,
	additionalRefs: z.array(credential).max(15).default([]),
	rotation: z
		.strictObject({
			next: root,
			previousRefs: z.array(credential).min(1).max(16),
		})
		.optional(),
});
const signature = z.strictObject({
	key: digest,
	value: z.string().regex(/^ed25519:[A-Za-z0-9+/]{86}==$/u),
});
const signatures = z.array(signature).min(1).max(32);
const rotation = z.strictObject({ next: root, signatures });
export const feedRelease = z.strictObject({
	schema: z.literal("hobo.desktop-update/v2"),
	tenant: digest,
	app: name,
	platform: z.enum(["linux", "darwin", "win32"]),
	arch: z.enum(["arm64", "x64", "universal"]),
	channel: name,
	platformSigner,
	sequence: positive,
	operationId: name,
	version: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.+_~-]{0,159}$/u),
	size: positive.max(512 * 1024 * 1024),
	digest,
	freight: digest,
	file: z
		.string()
		.regex(/^[a-f0-9]{64}\.(?:msi|exe|pkg|dmg|AppImage|deb|rpm)$/u),
	expiresAt: positive,
	keyGeneration: positive,
	rootDigest: digest,
});
const envelope = z.strictObject({
	release: feedRelease,
	signatures,
	rotations: z.array(rotation).max(64),
});
export type FeedRelease = z.infer<typeof feedRelease>;
export type FeedEnvelope = z.infer<typeof envelope>;
type Root = z.infer<typeof root>;
type Proofs = z.infer<typeof signatures>;

export function identity(value: JsonValue) {
	return sha256Digest(Buffer.from(canonicalJson(value)));
}

function keyId(pem: string) {
	const key = createPublicKey(pem);
	if (
		key.asymmetricKeyType !== "ed25519" ||
		key.export({ format: "pem", type: "spki" }) !== pem
	)
		throw new Error("Invalid Ed25519 feed public key.");
	return sha256Digest(key.export({ format: "der", type: "spki" }));
}

function members(group: Root) {
	const keys = new Map<string, string>(
		group.keys.map((pem) => [keyId(pem), pem]),
	);
	if (keys.size !== group.keys.length || group.threshold > keys.size)
		throw new Error("Invalid feed signing threshold.");
	return keys;
}

export function pinnedRoot(pem: string, policy: z.infer<typeof readerPolicy>) {
	const initial = root.parse({
		generation: 1,
		threshold: policy.threshold,
		keys: [pem, ...policy.additionalKeys],
		expiresAt: policy.rootExpiresAt,
	});
	members(initial);
	return initial;
}

export function decodeFeed(text: string) {
	const data = envelope.parse(parseJsonValue(text));
	if (canonicalJson(data) !== text) throw new Error("Invalid feed encoding.");
	return data;
}

function verifyThreshold(
	message: JsonValue,
	proofs: Proofs,
	required: Root[],
	revoked: readonly string[],
) {
	const groups = required.map(members);
	const all = new Map(groups.flatMap((group) => [...group]));
	const checked = new Set<string>();
	for (const proof of proofs) {
		const pem = all.get(proof.key);
		if (!pem || checked.has(proof.key) || revoked.includes(proof.key))
			throw new Error("Unknown, repeated or revoked feed key.");
		const verifier = createTrustRootVerifier([
			{ id: proof.key, publicKeyPem: pem },
		]);
		if (
			verifier.verify({
				providerId: "desktop",
				productDefinitionId: "hobo.desktop-update/v2",
				signature: proof.value,
				evidenceDigest: identity(message),
			}) !== "valid" ||
			Buffer.from(
				proof.value.slice(SIGNATURE_PREFIX.length),
				"base64",
			).toString("base64") !== proof.value.slice(SIGNATURE_PREFIX.length)
		)
			throw new Error("Untrusted desktop feed signature.");
		checked.add(proof.key);
	}
	if (
		required.some(
			(group, i) =>
				[...checked].filter((id) => groups[i]?.has(id)).length <
				group.threshold,
		)
	)
		throw new Error("Insufficient desktop feed signatures.");
}

function transition(current: Root, next: Root, scope: string) {
	if (next.generation !== current.generation + 1)
		throw new Error("Unexpected trust generation.");
	return {
		schema: "hobo.desktop-root/v2",
		scope,
		previous: identity(current),
		next,
	};
}

export function verifyFeedEnvelope(
	data: FeedEnvelope,
	initial: Root,
	scope: string,
	revoked: readonly string[],
) {
	let current = initial;
	const roots = [identity(initial)];
	for (const change of data.rotations) {
		verifyThreshold(
			transition(current, change.next, scope),
			change.signatures,
			[current, change.next],
			revoked,
		);
		current = change.next;
		roots.push(identity(current));
	}
	if (
		data.release.keyGeneration !== current.generation ||
		data.release.rootDigest !== identity(current) ||
		data.release.expiresAt > current.expiresAt
	)
		throw new Error("Untrusted desktop feed generation.");
	verifyThreshold(data.release, data.signatures, [current], revoked);
	return { current, roots };
}

export async function signFeedEnvelope(
	release: FeedRelease,
	previous: FeedEnvelope | undefined,
	initial: Root,
	scope: string,
	credentials: CredentialResolver,
	camp: string,
	refs: string[],
	policy: z.infer<typeof publisherPolicy>,
) {
	const current = previous?.rotations.at(-1)?.next ?? initial;
	const rotations = [...(previous?.rotations ?? [])];
	const next = policy.rotation?.next ?? current;
	async function signaturesFor(
		message: JsonValue,
		allowed: Root[],
		locators: string[],
	) {
		const keys = new Map(allowed.flatMap((group) => [...members(group)]));
		const values = new Map<string, string>();
		for (const locator of new Set(locators)) {
			const { token } = await credentials.resolve(
				locator,
				`cd-realize:${camp}`,
			);
			if (!token) throw new Error("Missing feed signing authority.");
			const key = createPrivateKey(token);
			const id = keyId(
				createPublicKey(key).export({ format: "pem", type: "spki" }).toString(),
			);
			if (!keys.has(id)) throw new Error("Unapproved feed signing key.");
			values.set(
				id,
				SIGNATURE_PREFIX +
					sign(null, Buffer.from(identity(message)), key).toString("base64"),
			);
		}
		return [...values].map(([key, value]) => ({ key, value }));
	}
	if (policy.rotation)
		rotations.push({
			next,
			signatures: await signaturesFor(
				transition(current, next, scope),
				[current, next],
				[...policy.rotation.previousRefs, ...refs],
			),
		});
	return envelope.parse({
		release,
		rotations,
		signatures: await signaturesFor(release, [next], refs),
	});
}
