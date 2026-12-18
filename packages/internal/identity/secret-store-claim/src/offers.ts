import type { SecretStoreOffer } from "./_generated/secret_store_claim_pb.js";
import { secretStoreError } from "./errors.js";

// public-contract: the capability id a deploy routes; the Yard's config-service row names it.
export const SECRET_STORE_CAPABILITY = "secrets.config-service/v1";

export type SecretStoreProvider = string;

/** How a workload signs in to the store; routing is secretless first. */
export const RUNTIME_AUTH = ["workload-identity", "stored-token"] as const;
export type RuntimeAuth = (typeof RUNTIME_AUTH)[number];
export type SecretStoreKind = string;

export const CLAIM_MECHANISMS = [
	"auth-md-claim",
	"provider-claim-url",
	"hobo-sealed-claim",
	"owner-sign-in",
] as const;
export type ClaimMechanism = (typeof CLAIM_MECHANISMS)[number];

/** An offer that passed its parser: the only shape selection accepts. */
export type ParsedSecretStoreOffer = Readonly<{
	kind: SecretStoreKind;
	preference: number;
	claimMechanism: ClaimMechanism;
	claimWindowMinutes: number;
	runtimeBinding: "built" | "designed";
	provider: SecretStoreProvider;
	runtimeAuth: RuntimeAuth;
	cost: string;
	availability: string;
	sourceUrl: string;
	checkedAt: string;
	record: SecretStoreOffer;
}>;

function oneOf<T extends string>(
	values: readonly T[],
	value: string,
): T | undefined {
	return values.find((candidate) => candidate === value);
}

export function parseSecretStoreKind(value: string): SecretStoreKind {
	const id = /^[a-z0-9][a-z0-9.-]{0,95}$/u.exec(value)?.[0];
	if (id !== undefined && id === value) return id;
	return secretStoreError(
		"SECRET_STORE_INVALID",
		"invalid secret store kind or provider identifier",
	);
}

/** Parse, don't validate: the CUE constraints of `#SecretStoreOffer`. */
export function parseSecretStoreOffer(
	record: SecretStoreOffer,
): ParsedSecretStoreOffer {
	const kind = parseSecretStoreKind(record.kind);
	const claimMechanism = oneOf(CLAIM_MECHANISMS, record.claimMechanism);
	const runtimeBinding = oneOf(["built", "designed"], record.runtimeBinding);
	const provider = parseSecretStoreKind(record.provider);
	const runtimeAuth = oneOf(RUNTIME_AUTH, record.runtimeAuth);
	const ok =
		claimMechanism !== undefined &&
		runtimeBinding !== undefined &&
		provider !== undefined &&
		runtimeAuth !== undefined &&
		record.preference >= 1 &&
		record.preference <= 16 &&
		record.claimWindowMinutes <= 10_080 &&
		(claimMechanism !== "provider-claim-url" ||
			record.claimWindowMinutes > 0) &&
		/^.{1,400}$/u.test(record.cost) &&
		/^.{1,400}$/u.test(record.availability) &&
		/^https:\/\/[A-Za-z0-9.-]+\//u.test(record.sourceUrl) &&
		/^\d{4}-\d{2}-\d{2}$/u.test(record.checkedAt);
	if (
		!ok ||
		claimMechanism === undefined ||
		runtimeBinding === undefined ||
		provider === undefined ||
		runtimeAuth === undefined
	)
		return secretStoreError(
			"SECRET_STORE_INVALID",
			`the ${kind} offer does not meet its constraints`,
		);
	return Object.freeze({
		kind,
		preference: record.preference,
		claimMechanism,
		claimWindowMinutes: record.claimWindowMinutes,
		runtimeBinding,
		provider,
		runtimeAuth,
		cost: record.cost,
		availability: record.availability,
		sourceUrl: record.sourceUrl,
		checkedAt: record.checkedAt,
		record,
	});
}
