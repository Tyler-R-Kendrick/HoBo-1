import {
	createCipheriv,
	createDecipheriv,
	type KeyObject,
	randomBytes,
} from "node:crypto";
import {
	type JsonWebKeySet,
	type JwtSvidIssuer,
	verifyJwtWithJwks,
} from "@hobo/identity-core";
import { isJsonObject } from "../json.js";
import { fingerprint } from "./files.js";
import {
	decodeSnapshot,
	encodeSnapshot,
	recoverFiles,
	type SnapshotObject,
} from "./snapshot.js";

export interface PortableProfile {
	readonly version: string;
	readonly bindings: readonly string[];
	readonly missingFeatures: readonly string[];
	readonly artifacts: Readonly<Record<"web" | "worker", string>>;
	readonly backupDigest: string;
}

export interface PortableEvidence {
	readonly attestation: string;
	readonly encrypted: Uint8Array;
}

export interface PortableTrust {
	readonly issuer: string;
	readonly jwks: JsonWebKeySet;
	readonly nowSeconds: number;
}

const audience = "hobo.application.export/v1";
const subject = "spiffe://hobo/application-exporter";
const label = /^[A-Za-z0-9_-]{1,80}$/;

function manifest(profile: PortableProfile) {
	if (profile.missingFeatures.length)
		throw new Error("Resolve unsupported application features before export");
	if (
		!/^\d+\.\d+\.\d+$/.test(profile.version) ||
		profile.bindings.some((binding) => !label.test(binding)) ||
		new Set(profile.bindings).size !== profile.bindings.length
	)
		throw new Error("Check the application version and binding labels");
	const { web, worker } = profile.artifacts;
	if (
		![web, worker, profile.backupDigest].every((hash) =>
			/^[a-f0-9]{64}$/.test(hash),
		)
	)
		throw new Error("Pin every application artifact and backup digest");
	return JSON.stringify({
		format: audience,
		version: profile.version,
		bindings: [...profile.bindings].sort(),
		missingFeatures: [],
		artifacts: { web, worker },
		backup: profile.backupDigest,
		requires: { web: ["database", "files"], worker: ["database", "files"] },
		limits: [
			"Offline SQLite snapshot and ordinary files",
			"No controller state, secrets, or provider permissions",
		],
		steps: [
			"Check the signed digests against the approved version.",
			"Restore to an empty application directory.",
			"Reauthorize named bindings at the destination.",
			"Start the worker and web artifact using the owner-approved runtime.",
			"Check HTTP, worker completion, rows and attachments before rerouting.",
		],
	});
}

function verifyObjects(
	profile: PortableProfile,
	objects: readonly SnapshotObject[],
) {
	const [metadata, web, worker, ...files] = objects;
	if (
		metadata?.path !== "manifest.json" ||
		Buffer.from(metadata.bytes).toString() !== manifest(profile) ||
		web?.path !== "app/web" ||
		worker?.path !== "app/worker" ||
		fingerprint(web.bytes) !== profile.artifacts.web ||
		fingerprint(worker.bytes) !== profile.artifacts.worker ||
		files.some((file) => !file.path.startsWith("data/")) ||
		fingerprint(
			encodeSnapshot(
				files.map((file) => ({ path: file.path.slice(5), bytes: file.bytes })),
			),
		) !== profile.backupDigest
	)
		throw new Error("Export does not match the pinned inventory");
}

export async function exportApplication(
	profile: PortableProfile,
	contents: {
		web: Uint8Array;
		worker: Uint8Array;
		files: readonly SnapshotObject[];
	},
	options: {
		issuer: JwtSvidIssuer;
		nowSeconds: number;
		expiresSeconds: number;
		key: KeyObject;
		scan: (plaintext: Uint8Array) => Promise<boolean>;
	},
) {
	const metadata = manifest(profile);
	const data = encodeSnapshot([
		{ path: "manifest.json", bytes: Buffer.from(metadata) },
		{ path: "app/web", bytes: contents.web },
		{ path: "app/worker", bytes: contents.worker },
		...contents.files.map(({ path, bytes }) => ({
			path: `data/${path}`,
			bytes,
		})),
	]);
	verifyObjects(profile, decodeSnapshot(data));
	if (
		!Number.isSafeInteger(options.nowSeconds) ||
		!Number.isSafeInteger(options.expiresSeconds) ||
		options.expiresSeconds <= options.nowSeconds ||
		(await options.scan(Uint8Array.from(data))) !== true
	)
		throw new Error(
			"Check the signing interval and remove credentials or identifiers before exporting",
		);
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", options.key, nonce);
	cipher.setAAD(Buffer.from(metadata));
	const payload = Buffer.concat([cipher.update(data), cipher.final()]);
	const encrypted = Buffer.concat([nonce, cipher.getAuthTag(), payload]);
	const attestation = await options.issuer.signJwtSvid({
		sub: subject,
		aud: audience,
		tenant: "portable",
		parentPrincipal: { kind: "service", id: "exporter" },
		codeVersion: { digest: fingerprint(encrypted), version: profile.version },
		scope: [],
		exp: options.expiresSeconds,
		nbf: options.nowSeconds,
		iat: options.nowSeconds,
	});
	return { attestation, encrypted };
}

export async function recoverApplication(
	profile: PortableProfile,
	bundle: PortableEvidence,
	trust: PortableTrust,
	options: {
		parent: string;
		key: KeyObject | undefined;
		reauthorize: (binding: string) => Promise<boolean>;
		probe: (
			target: string,
		) => Promise<{ http: boolean; worker: boolean; records: boolean }>;
	},
) {
	const start = performance.now();
	const approved = structuredClone(profile);
	const metadata = manifest(approved);
	if (!options.key) throw new Error("Reauthorize the application export key");
	if (
		!Number.isSafeInteger(trust.nowSeconds) ||
		bundle.attestation.length > 16384 ||
		bundle.attestation.split(".").length !== 3 ||
		bundle.encrypted.length > 64 * 1024 * 1024 + 28
	)
		throw new Error("Check the export format and verification clock");
	const encrypted = Buffer.from(bundle.encrypted);
	const { claims } = await verifyJwtWithJwks(bundle.attestation, trust.jwks, {
		issuer: trust.issuer,
		audience,
		now: trust.nowSeconds,
	});
	if (
		claims.sub !== subject ||
		claims.tenant !== "portable" ||
		!Array.isArray(claims.scope) ||
		claims.scope.length !== 0 ||
		!isJsonObject(claims.codeVersion) ||
		claims.codeVersion.digest !== fingerprint(encrypted) ||
		claims.codeVersion.version !== approved.version
	)
		throw new Error("Export signature does not bind these artifacts");
	const decipher = createDecipheriv(
		"aes-256-gcm",
		options.key,
		encrypted.subarray(0, 12),
	);
	decipher.setAAD(Buffer.from(metadata));
	decipher.setAuthTag(encrypted.subarray(12, 28));
	let objects: SnapshotObject[];
	try {
		objects = decodeSnapshot(
			Buffer.concat([
				decipher.update(encrypted.subarray(28)),
				decipher.final(),
			]),
		);
	} catch {
		throw new Error(
			"Check the export key, approved profile and archive integrity",
		);
	}
	verifyObjects(approved, objects);
	for (const binding of approved.bindings)
		if ((await options.reauthorize(binding)) !== true)
			throw new Error(`Reauthorize binding ${binding}`);
	const target = await recoverFiles(options.parent, objects, async (dir) => {
		const proof = await options.probe(dir);
		return (
			proof.http === true && proof.worker === true && proof.records === true
		);
	});
	return {
		target,
		version: approved.version,
		elapsedMs: Math.ceil(performance.now() - start),
		manifest: metadata,
	};
}
