import { create } from "@bufbuild/protobuf";
import {
	type ParsedSecretStoreOffer,
	parseSecretStoreOffer,
	SecretStoreOfferSchema,
	secretStoreError,
} from "@hobo/identity-secret-store-claim";

export const SECRET_STORE_KINDS = [
	"auth-md",
	"cloudflare-temporary",
	"infisical-self-hosted",
	"infisical-cloud-attach",
	"1password-attach",
	"bitwarden-attach",
] as const;

export function parseBindingKind(
	value: string,
): (typeof SECRET_STORE_KINDS)[number] {
	return (
		SECRET_STORE_KINDS.find((kind) => kind === value) ??
		secretStoreError(
			"SECRET_STORE_INVALID",
			"unsupported secret store binding kind",
		)
	);
}

const READ = "2026-11-12";

export const DEFAULT_SECRET_STORE_OFFERS: readonly ParsedSecretStoreOffer[] =
	Object.freeze(
		[
			{
				kind: "infisical-cloud-attach",
				provider: "infisical",
				runtimeAuth: "workload-identity",
				preference: 1,
				claimMechanism: "owner-sign-in",
				claimWindowMinutes: 0,
				runtimeBinding: "built",
				cost: "Infisical Cloud's free plan; limits checked when the organization is used.",
				availability:
					"Attach-only: the owner signs in once with the Infisical CLI; Infisical Cloud offers no agent or delegated way to create an organization or a machine identity.",
				sourceUrl: "https://app.infisical.com/api/docs/json",
				checkedAt: READ,
			},
			{
				kind: "infisical-self-hosted",
				provider: "infisical",
				runtimeAuth: "workload-identity",
				preference: 2,
				claimMechanism: "hobo-sealed-claim",
				claimWindowMinutes: 0,
				runtimeBinding: "built",
				cost: "No vendor fee (open source); Infisical, PostgreSQL and Redis run on the owner's compute fleet hosts, whose cost is the owner's.",
				availability:
					"The relay reads config only while that host runs: the host's availability becomes the relay's.",
				sourceUrl:
					"https://infisical.com/docs/self-hosting/guides/automated-bootstrapping",
				checkedAt: READ,
			},
			{
				kind: "auth-md",
				provider: "auth-md",
				runtimeAuth: "workload-identity",
				preference: 3,
				claimMechanism: "auth-md-claim",
				claimWindowMinutes: 0,
				runtimeBinding: "designed",
				cost: "Whatever the discovered store charges; read from its offer at deploy time.",
				availability:
					"Any store whose protected-resource metadata advertises anonymous agent registration. No secret manager checked on 2026-11-12 publishes auth.md.",
				sourceUrl: "https://workos.com/auth-md/docs/flows/anonymous",
				checkedAt: READ,
			},
			{
				kind: "cloudflare-temporary",
				provider: "cloudflare",
				runtimeAuth: "workload-identity",
				preference: 4,
				claimMechanism: "provider-claim-url",
				claimWindowMinutes: 60,
				runtimeBinding: "designed",
				cost: "No charge on the temporary account; after the claim, the owner's Cloudflare plan (Workers, KV and Durable Objects free allowances).",
				availability:
					"Account creation is rate-limited; an account not claimed within 60 minutes is deleted with everything in it. Secret bindings are not listed as supported on temporary accounts.",
				sourceUrl:
					"https://developers.cloudflare.com/workers/platform/claim-deployments/",
				checkedAt: READ,
			},
			{
				kind: "1password-attach",
				provider: "1password",
				runtimeAuth: "stored-token",
				preference: 5,
				claimMechanism: "owner-sign-in",
				claimWindowMinutes: 0,
				runtimeBinding: "designed",
				cost: "The owner's 1Password plan; workload identity (preview) needs 1Password Business.",
				availability:
					"A workload signs in with a service-account token; the workload-identity preview federates GitHub Actions and custom OIDC but still needs a stored integration key, and does not list Vercel. Owner side only.",
				sourceUrl: "https://www.1password.dev/brokered-access",
				checkedAt: READ,
			},
			{
				kind: "bitwarden-attach",
				provider: "bitwarden",
				runtimeAuth: "stored-token",
				preference: 6,
				claimMechanism: "owner-sign-in",
				claimWindowMinutes: 0,
				runtimeBinding: "designed",
				cost: "The owner's Bitwarden Secrets Manager plan.",
				availability:
					"Machine accounts sign in with an access token (no expiry by default); no OIDC federation is documented. Owner side only.",
				sourceUrl: "https://bitwarden.com/help/access-tokens/",
				checkedAt: READ,
			},
		].map((fields) =>
			parseSecretStoreOffer(create(SecretStoreOfferSchema, fields)),
		),
	);
