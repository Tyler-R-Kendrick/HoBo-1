import type {
	AcceptTrust,
	FederatedTrustOutcome,
	JunctionDefinition,
	JunctionFederationPlan,
	PolicyPackDistribution,
	RegistryBundleDistribution,
	TrustAnchorExchange,
	YardTrustRecords,
} from "./types.js";

export function deriveFederationPlan<Trust = unknown>(
	definition: JunctionDefinition,
	trust: YardTrustRecords<Trust> = {},
): JunctionFederationPlan<Trust> {
	const names = definition.members.map((member) => member.yardName);

	const trustExchanges: TrustAnchorExchange<Trust>[] = [];
	const registryBundles: RegistryBundleDistribution[] = [];
	for (const fromYard of names) {
		for (const toYard of names) {
			if (fromYard === toYard) continue;
			trustExchanges.push({
				kind: "trust-anchor-exchange",
				fromYard,
				toYard,
				trust: Object.hasOwn(trust, fromYard)
					? (trust[fromYard] ?? null)
					: null,
			});
			registryBundles.push({
				kind: "registry-bundle-distribution",
				fromYard,
				toYard,
				bundleRef: `registry-bundle://${fromYard}/${definition.name}`,
				signed: true,
			});
		}
	}

	const policyPacks: PolicyPackDistribution[] = names.map((toYard) => ({
		kind: "policy-pack-distribution",
		toYard,
		packRef: `policy-pack://${definition.name}/default`,
		signed: true,
	}));

	return { trustExchanges, policyPacks, registryBundles };
}

export function acceptFederatedTrust<Trust, Pinned>(
	exchange: TrustAnchorExchange<Trust>,
	pinned: Pinned | undefined,
	acceptTrust: AcceptTrust<Trust, Pinned>,
): FederatedTrustOutcome<Pinned> {
	if (exchange.trust === null)
		return {
			ok: false,
			error: {
				code: "invalid-request",
				message: `${exchange.fromYard} has not published its trust record`,
				detail: { check: "trust" },
			},
		};
	return acceptTrust(pinned, exchange.trust);
}
