import type { JournalMemberProvisioner } from "@hobo/cd";
import { createFetchTransport, createNeonClient } from "@hobo/data-neon";

import {
	type DurableClaimStore,
	secretStoreClaims,
} from "./secret-store-claims.js";

export function neonJournalProvisioner(
	fetchImpl: typeof globalThis.fetch = globalThis.fetch,

	claims?: (
		store: Parameters<JournalMemberProvisioner["create"]>[0]["store"],
	) => DurableClaimStore,
): JournalMemberProvisioner {
	return {
		plan: "neon-claimable",
		...(claims === undefined
			? { requiredOwnerStoreCapability: "atomic-create" as const }
			: undefined),
		async create({ idempotencyKey, store: owner }) {
			const store = (
				claims ??
				((opened) =>
					secretStoreClaims(opened, { prefix: "HOBO_CD_JOURNAL_CLAIM_" }))
			)(owner);
			const client = createNeonClient({
				transport: createFetchTransport({ fetchImpl }),
				store,
				clock: () => Date.now(),
			});
			const { response } = await client.createDatabase({
				ref: "hobo-cd",
				idempotencyKey,
			});
			if (response.connectionString === null)
				throw new Error(
					"Neon returned a database that was already claimed, without its connection string",
				);
			return {
				connectionString: response.connectionString,
				claimUrl: response.claimUrl,
			};
		},
	};
}

export function defaultJournalProvisioners(): readonly JournalMemberProvisioner[] {
	return [neonJournalProvisioner()];
}
