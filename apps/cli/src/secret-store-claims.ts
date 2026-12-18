import type { OpenedSecretStore } from "@hobo/ci";
import {
	ClaimStoreUnavailableError,
	supportsAtomicOwnerClaim,
} from "@hobo/ci/owner-store-errors";
import type { IdempotencyRecord, IdempotencyStore } from "@hobo/data-neon";
import { z } from "zod";

// A durable, owner-scoped idempotency store for creates that have no
// server-side idempotency (Neon Claimable Postgres), kept in the owner's
// secret store so every machine signed in to it sees the same claims.
//
// Each attempt at an intent is its own entry, `<prefix><intent>.<n>`, made
// with the store's atomic create-if-absent (`SecretsPort.createOnly`): of two
// machines claiming attempt n, exactly one creates it, and the other sees the
// winner's record. Its terminal outcome is a separate immutable entry, so a
// delayed writer cannot overwrite a later attempt. A definitely failed attempt
// is followed by attempt n + 1;
// an in-flight one is never taken over, so a crash mid-create is adopted or
// refused, never repeated. Records (and the database ids in them) stay in
// private custody: the secret store.
//
// A store that cannot create atomically has no `createOnly`, and this refuses
// it rather than emulating a claim with read-then-write.

const Attempt = z
	.object({
		key: z.string().min(1),
		state: z.enum(["in-flight", "created", "failed"]),
		ref: z.string().min(1),
		attemptedAtMs: z.number().int().nonnegative(),
		databaseId: z.string().min(1).optional(),
	})
	.strict();

/** The longest run of failed attempts read before giving up on an intent. */
const MAX_ATTEMPTS = 64;

export { ClaimStoreUnavailableError } from "@hobo/ci/owner-store-errors";

/** The idempotency store, marked durable for callers that require one. */
export type DurableClaimStore = IdempotencyStore & {
	readonly durability: "durable";
};

function entryName(prefix: string, key: string, attempt: number): string {
	// Store names are identifiers: the intent key's other characters go.
	const safe = key.replace(/[^A-Za-z0-9_]/gu, "_").toUpperCase();
	return `${prefix}${safe}_${attempt}`;
}

export function secretStoreClaims(
	store: OpenedSecretStore,
	options: { readonly prefix: string; readonly allowFixture?: boolean },
): DurableClaimStore {
	const createOnly = store.port.createOnly?.bind(store.port);
	if (
		createOnly === undefined ||
		!supportsAtomicOwnerClaim(store, options.allowFixture)
	)
		throw new ClaimStoreUnavailableError();

	// A provisioner creates a store per operation. An instance cannot claim the
	// same key twice: the IdempotencyStore interface carries no attempt token on
	// put, so reusing it could let an old callback finish a newer attempt.
	const claimedKeys = new Set<string>();
	const held = new Map<string, { attempt: number; ref: string }>();

	const readEntry = async (
		key: string,
		name: string,
	): Promise<IdempotencyRecord | undefined> => {
		const result = await store.port.access(name);
		if (result.status !== "ok") {
			if (result.code === "secret-not-found") return undefined;
			throw new Error("Cannot read the provisioning claim.");
		}
		let parsed: ReturnType<typeof Attempt.safeParse>;
		try {
			parsed = Attempt.safeParse(JSON.parse(result.material ?? "null"));
		} catch {
			// JSON's parser error may quote part of the stored material.
			throw new Error("The provisioning claim is not valid.");
		}
		if (!parsed.success || parsed.data.key !== key)
			throw new Error("The provisioning claim is not valid.");
		const { databaseId, ...rest } = parsed.data;
		return databaseId === undefined ? rest : { ...rest, databaseId };
	};

	const read = async (key: string, attempt: number) => {
		const name = entryName(options.prefix, key, attempt);
		const claim = await readEntry(key, name);
		if (claim === undefined) return undefined;
		if (claim.state !== "in-flight")
			throw new Error(`The provisioning claim in ${store.id} is not valid.`);
		const terminal = await readEntry(key, `${name}_RESULT`);
		if (terminal === undefined) return claim;
		if (terminal.state === "in-flight" || terminal.ref !== claim.ref)
			throw new Error("The provisioning claim is not valid.");
		return terminal;
	};

	/** The newest attempt and its number, or none. */
	const latest = async (key: string) => {
		let found: { record: IdempotencyRecord; attempt: number } | undefined;
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
			const record = await read(key, attempt);
			if (record === undefined) return found;
			found = { record, attempt };
		}
		throw new Error(
			`The provisioning intent ${key} has failed ${MAX_ATTEMPTS} times; resolve it before trying again.`,
		);
	};

	return {
		visibility: "private-custody",
		durability: "durable",
		async get(key) {
			return (await latest(key))?.record;
		},
		async claim(record) {
			if (record.state !== "in-flight" || record.databaseId !== undefined)
				throw new Error("A provisioning claim must start in flight.");
			if (claimedKeys.has(record.key))
				throw new Error("A claim store instance cannot reuse an intent.");
			const newest = await latest(record.key);
			if (claimedKeys.has(record.key))
				throw new Error("A claim store instance cannot reuse an intent.");
			if (newest !== undefined && newest.record.state !== "failed")
				return false;
			const attempt = (newest?.attempt ?? 0) + 1;
			const outcome = await createOnly(
				entryName(options.prefix, record.key, attempt),
				JSON.stringify(record),
			);
			if (outcome.created) {
				claimedKeys.add(record.key);
				held.set(record.key, { attempt, ref: record.ref });
			}
			return outcome.created;
		},
		async put(record) {
			const claim = held.get(record.key);
			if (
				claim === undefined ||
				claim.ref !== record.ref ||
				record.state === "in-flight" ||
				(record.state === "created") !== (record.databaseId !== undefined)
			)
				throw new Error(
					`No matching claim is held for ${record.key}, or its outcome is invalid.`,
				);
			// Consume before awaiting, including when the provider result is
			// ambiguous: no other callback may finish this attempt differently.
			held.delete(record.key);
			const outcome = await createOnly(
				`${entryName(options.prefix, record.key, claim.attempt)}_RESULT`,
				JSON.stringify(record),
			);
			if (!outcome.created)
				throw new Error(`The claim outcome for ${record.key} already exists.`);
		},
	};
}
