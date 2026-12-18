import type { Offer } from "./_generated/ci_pb.js";

type Payer = Pick<Offer, "provider" | "providerAccountId">;

export function hasCiPayer(payer: Payer): boolean {
	return (
		/^[A-Za-z0-9_-]{1,80}$/.test(payer.provider) &&
		payer.providerAccountId.trim().length > 0
	);
}

export function hasUniqueCiOfferPayers(offers: readonly Offer[]): boolean {
	return (
		offers.every(hasCiPayer) &&
		new Set(offers.map(ciPayerId)).size === offers.length
	);
}

export type CiPayerId = `${string}:${string}`;

export function ciPayerId(account: Payer): CiPayerId {
	return `${account.provider}:${account.providerAccountId}`;
}
