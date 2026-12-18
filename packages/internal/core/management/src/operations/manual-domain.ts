import { type DnsProvider, parseTenantId } from "@hobo/core";
import { observeIngress } from "./domain-evidence.js";
import {
	canonicalDomain,
	type DomainAuthority,
	DomainChange,
	type DomainIntent,
	type DomainObservation,
} from "./routes.js";

type Ownership = Pick<
	DomainObservation,
	"certificate" | "routeRevision" | "revision" | "ownership"
>;
type ManualReview = Readonly<{
	zone: string;
	tenant: string;
	environment: string;
	hostname: string;
	gatewayHostname: string;
	provider: Pick<DnsProvider, "list">;
	inventory: (intent: DomainIntent) => Promise<Ownership>;
	authorize: DomainAuthority["authorize"];
	switchVerified: DomainAuthority["switchVerified"];
	endpoint: Parameters<typeof observeIngress>[1];
}>;
export function manualDomain(options: ManualReview) {
	const {
		provider,
		inventory,
		authorize,
		switchVerified,
		environment,
		tenant,
	} = options;
	const host = canonicalDomain(options.hostname),
		zone = canonicalDomain(options.zone);
	const gateway = canonicalDomain(options.gatewayHostname);
	const actor = parseTenantId(tenant);
	const destination = { ...options.endpoint };
	if (host === zone || !host.endsWith(`.${zone}`))
		throw new Error("Expected a subdomain in the reviewed zone");
	return new DomainChange({
		authorize,
		switchVerified,
		replaceOwned: async () => {
			throw new Error(
				"Apply the reviewed CNAME manually and obtain a fresh review",
			);
		},
		observe: async (intent) => {
			if (
				intent.tenant !== tenant ||
				intent.environment !== environment ||
				canonicalDomain(intent.host) !== host
			)
				throw new Error("Domain outside approved scope");
			if (canonicalDomain(intent.desired.target) !== gateway)
				throw new Error("Destination outside the reviewed gateway");
			const prior = { ...(await inventory(structuredClone(intent))) };
			const records = (await provider.list(actor, zone)).filter(
				(r) => r.name.toLowerCase().replace(/\.$/u, "") === host,
			);
			const first = records[0];
			const safe =
				records.length === 1 &&
				first?.type === "CNAME" &&
				first.ttl !== undefined;
			const ownership =
				records.length === 0 && prior.ownership === "vacant"
					? "vacant"
					: safe && prior.ownership === "owned"
						? "owned"
						: "foreign";
			const record =
				safe && first?.ttl !== undefined
					? { target: first.content, ttlSeconds: first.ttl }
					: null;
			if (ownership === "foreign")
				return {
					...prior,
					ownership,
					record,
					challengeMatched: false,
					httpsHealthy: false,
				};
			const proof = await observeIngress(intent, destination);
			const latest = { ...(await inventory(structuredClone(intent))) };
			if (
				latest.revision !== prior.revision ||
				latest.ownership !== prior.ownership ||
				latest.routeRevision !== prior.routeRevision
			)
				throw new Error("Ownership changed during verification");
			return {
				...latest,
				ownership,
				record,
				challengeMatched: proof.challengeMatched,
				httpsHealthy: proof.httpsHealthy,
			};
		},
	});
}
