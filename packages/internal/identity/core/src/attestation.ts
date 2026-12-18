import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
	HOST_ATTESTATION_CONTEXT,
	type KeyAlgorithm,
	KeyPurpose,
	type PublicKeyRef,
	type SignedEnvelope,
} from "@hobo/fleet-core";
import { verifyEnvelope } from "@hobo/fleet-core/keys";
import {
	envelopeAlgorithmOf,
	launchMeasurementBytes,
	SIGN_KEY_SUFFIX,
} from "./fleet/host-envelope.js";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonValue,
} from "./json.js";

// public-contract: the schema id every attestation document carries and every verifier checks.
export const ATTESTATION_SCHEMA_VERSION = "hobo.workload-attestation/v1";

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const PRINCIPAL_KINDS = new Set(["user", "agent", "service", "workload"]);

export type PrincipalRef = Readonly<{
	kind: string;
	id: string;
}>;

export type LaunchMeasurement = Readonly<{
	runId: string;
	tenant: string;
	parentPrincipal: PrincipalRef;
	codeVersion: Readonly<{ digest: string; version: string }>;
	componentImageDigest: string;
	hostId: string;
	issuedAt: string;
	expiresAt: string;
	nonce: string;
	isolationTier: string;
}>;

export type AttestationDocument = Readonly<{
	schemaVersion: string;
	runId: string;
	claimed: JsonObject;
	launchMeasurement: LaunchMeasurement;
	hostSignature: Readonly<{
		algorithm: string;
		hostId: string;
		keyId: string;
		value: string;
	}>;
}>;

export type AttestationVerdict =
	| Readonly<{
			state: "attested";
			reason: string;
			binding: Readonly<{
				runId: string;
				tenant: string;
				parentPrincipal: PrincipalRef;
				codeVersion: Readonly<{ digest: string; version: string }>;
				componentImageDigest: string;
			}>;
			claimConflict?: Readonly<{
				field: string;
				claimed: unknown;
				measured: unknown;
			}>;
	  }>
	| Readonly<{
			state: "unattested";
			reason: string;
	  }>;

export type HostAttestor = Readonly<{
	createDocument(
		input: Readonly<{
			launchMeasurement: LaunchMeasurement;
			claimed?: JsonObject;
		}>,
	): Promise<AttestationDocument>;
	publicKeys(): readonly Readonly<{
		hostId: string;
		keyId: string;
		verificationKey: string;
	}>[];
}>;

export function createFixtureHostAttestor(options: {
	hostId: string;
	keyId?: string;
}): HostAttestor {
	const hostId = options.hostId;
	const keyId = options.keyId ?? `${hostId}-key-1`;
	const verificationKey = `fixture-host-key:${hostId}:${keyId}`;

	return {
		createDocument(input) {
			const measured = { ...input.launchMeasurement };
			return Promise.resolve({
				schemaVersion: ATTESTATION_SCHEMA_VERSION,
				runId: measured.runId,
				claimed: input.claimed ?? {},
				launchMeasurement: measured,
				hostSignature: {
					algorithm: "fixture-hmac-sha256",
					hostId,
					keyId,
					value: signLaunchMeasurement(measured, verificationKey),
				},
			});
		},
		publicKeys() {
			return [{ hostId, keyId, verificationKey }];
		},
	};
}

export function verifyWorkloadAttestation<T>(
	document: T,
	options: {
		knownImageDigests?: readonly string[];
		hostPublicKeys?: readonly {
			hostId: string;
			keyId: string;
			verificationKey: string;
		}[];
		now?: string;
	} = {},
): AttestationVerdict {
	const fail = (reason: string): AttestationVerdict => ({
		state: "unattested",
		reason,
	});

	if (!isPlainObject(document)) {
		return fail("attestation-document-invalid");
	}
	if (document.schemaVersion !== ATTESTATION_SCHEMA_VERSION) {
		return fail("attestation-document-invalid");
	}
	if (!isPlainObject(document.launchMeasurement)) {
		return fail("launch-measurement-invalid");
	}

	// SAFETY: assertion to `document.launchMeasurement as LaunchMeasurement` is required at this boundary.
	const measurement = document.launchMeasurement as LaunchMeasurement;
	const measurementError = validateLaunchMeasurement(measurement);
	if (measurementError) {
		return fail(measurementError);
	}
	if (document.runId !== measurement.runId) {
		return fail("run-id-mismatch");
	}
	if (!document.hostSignature) {
		return fail("host-signature-missing");
	}
	if (
		!verifyHostSignature(
			measurement,
			// SAFETY: assertion to `document.hostSignature as AttestationDocument["hostSignature"]` is required at this boundary.
			document.hostSignature as AttestationDocument["hostSignature"],
			options.hostPublicKeys ?? [],
		)
	) {
		return fail("host-signature-invalid");
	}

	const nowMs = Date.parse(options.now ?? new Date().toISOString());
	if (Date.parse(measurement.issuedAt) > nowMs) {
		return fail("launch-measurement-not-yet-valid");
	}
	if (Date.parse(measurement.expiresAt) <= nowMs) {
		return fail("launch-measurement-expired");
	}

	const knownDigests = new Set(options.knownImageDigests ?? []);
	if (!knownDigests.has(measurement.componentImageDigest)) {
		return fail("unknown-component-image");
	}

	const verdict: AttestationVerdict = {
		state: "attested",
		reason: "host-signature-valid",
		binding: {
			runId: measurement.runId,
			tenant: measurement.tenant,
			parentPrincipal: { ...measurement.parentPrincipal },
			codeVersion: { ...measurement.codeVersion },
			componentImageDigest: measurement.componentImageDigest,
		},
	};

	const claimConflict = detectClaimConflict(
		// SAFETY: assertion to `document.claimed as JsonObject` is required at this boundary.
		document.claimed as JsonObject,
		measurement,
	);
	if (claimConflict) {
		return { ...verdict, claimConflict };
	}

	return verdict;
}

function verifyHostSignature(
	measurement: LaunchMeasurement,
	signature: AttestationDocument["hostSignature"],
	hostPublicKeys: readonly {
		hostId: string;
		keyId: string;
		verificationKey: string;
	}[],
): boolean {
	if (!isPlainObject(signature)) return false;
	const envelopeAlgorithm = envelopeAlgorithmOf(signature.algorithm);
	if (envelopeAlgorithm !== undefined) {
		return verifyFleetEnvelopeSignature(
			measurement,
			signature,
			envelopeAlgorithm,
			hostPublicKeys,
		);
	}
	if (signature.algorithm !== "fixture-hmac-sha256") return false;
	const key = hostPublicKeys.find(
		(candidate) =>
			candidate.hostId === signature.hostId &&
			candidate.keyId === signature.keyId,
	);
	if (!key) {
		return false;
	}
	const expected = signLaunchMeasurement(measurement, key.verificationKey);
	const actual = Buffer.from(signature.value, "hex");
	const expectedBuffer = Buffer.from(expected, "hex");
	if (actual.length !== expectedBuffer.length) {
		return false;
	}
	return timingSafeEqual(actual, expectedBuffer);
}

function verifyFleetEnvelopeSignature(
	measurement: LaunchMeasurement,
	signature: AttestationDocument["hostSignature"],
	algorithm: KeyAlgorithm,
	hostPublicKeys: readonly {
		hostId: string;
		keyId: string;
		verificationKey: string;
	}[],
): boolean {
	if (signature.keyId !== `${signature.hostId}${SIGN_KEY_SUFFIX}`) return false;
	if (measurement.hostId !== signature.hostId) return false;
	const key = hostPublicKeys.find(
		(candidate) =>
			candidate.hostId === signature.hostId &&
			candidate.keyId === signature.keyId,
	);
	if (!key || !isJsonString(signature.value)) return false;
	const parts = signature.value.split(".");
	if (parts.length !== 2) return false;
	const [encodedPayload = "", encodedSignature = ""] = parts;
	const envelope: SignedEnvelope = {
		$typeName: "hobo.fleet.SignedEnvelope",
		context: HOST_ATTESTATION_CONTEXT,
		keyId: signature.keyId,
		algorithm,
		payload: new Uint8Array(Buffer.from(encodedPayload, "base64url")),
		signature: new Uint8Array(Buffer.from(encodedSignature, "base64url")),
	};
	const ref: PublicKeyRef = {
		$typeName: "hobo.fleet.PublicKeyRef",
		purpose: KeyPurpose.SIGN,
		keyId: key.keyId,
		algorithm,
		value: key.verificationKey,
	};
	if (!verifyEnvelope(envelope, HOST_ATTESTATION_CONTEXT, ref)) return false;
	const signed = parseJsonValue(Buffer.from(envelope.payload).toString("utf8"));
	return (
		isPlainObject(signed) &&
		launchMeasurementBytes(signed) === launchMeasurementBytes(measurement)
	);
}

function signLaunchMeasurement(
	measurement: LaunchMeasurement,
	verificationKey: string,
): string {
	return createHmac("sha256", verificationKey)
		.update(digestCanonical(measurement))
		.digest("hex");
}

function digestCanonical(measurement: LaunchMeasurement): string {
	return `sha256:${createHash("sha256").update(launchMeasurementBytes(measurement)).digest("hex")}`;
}

function validateLaunchMeasurement(
	measurement: LaunchMeasurement,
): string | null {
	if (!measurement.runId) return "launch-measurement-invalid";
	if (!measurement.tenant) return "launch-measurement-invalid";
	if (!isPrincipal(measurement.parentPrincipal))
		return "parent-principal-invalid";
	if (
		!measurement.codeVersion?.digest ||
		!DIGEST_PATTERN.test(measurement.codeVersion.digest)
	) {
		return "code-version-invalid";
	}
	if (!DIGEST_PATTERN.test(measurement.componentImageDigest))
		return "component-image-digest-invalid";
	if (!measurement.hostId) return "launch-measurement-invalid";
	if (
		!ISO_PATTERN.test(measurement.issuedAt) ||
		!ISO_PATTERN.test(measurement.expiresAt)
	) {
		return "launch-measurement-timestamp-invalid";
	}
	if (!measurement.nonce) return "launch-measurement-invalid";
	if (!measurement.isolationTier) return "launch-measurement-invalid";
	return null;
}

function detectClaimConflict(
	claimed: JsonObject,
	measurement: LaunchMeasurement,
): { field: string; claimed: unknown; measured: unknown } | undefined {
	if (claimed.tenant !== undefined && claimed.tenant !== measurement.tenant) {
		return {
			field: "tenant",
			claimed: claimed.tenant,
			measured: measurement.tenant,
		};
	}
	return undefined;
}

function isPrincipal(value: JsonValue): value is PrincipalRef {
	return (
		isPlainObject(value) &&
		isJsonString(value.kind) &&
		PRINCIPAL_KINDS.has(value.kind) &&
		isJsonString(value.id)
	);
}

function isPlainObject<T>(value: T): value is T & JsonObject {
	return isJsonObject(value) && value !== null && !Array.isArray(value);
}
