import type { RegistrableProvider } from "@hobo/control-plane";

export const SECRET_STORE_PROVIDERS = Object.freeze({
	infisical: {
		label: "Infisical",
		reference: "infisical://<project>/<environment>/<folder>/<name>",
		workloadSignIn: "OIDC Auth (no secret to keep)",
	},
	bitwarden: {
		label: "Bitwarden Secrets Manager",
		reference: "bitwarden://<organization>/<project>/<name>",
		workloadSignIn: "a machine account token the platform keeps",
	},
	"1password": {
		label: "1Password",
		reference: "op://<vault>/<item>/value",
		workloadSignIn: "a service account token the platform keeps",
	},
} as const);

export type SecretStoreProviderId = keyof typeof SECRET_STORE_PROVIDERS;

const SECRET_OPERATIONS: readonly string[] = Object.freeze(["access", "put"]);

export function createSecretStoreProvider(
	store: SecretStoreProviderId,
): RegistrableProvider {
	const id = `secret-store:${store}`;
	const facts = SECRET_STORE_PROVIDERS[store];
	return {
		id,
		regions: ["global"],
		capabilities: [
			{
				port: "secretRef",
				satisfies(request) {
					if (request.port !== "secretRef") return { kind: "none" };
					const missing = (request.features ?? []).filter(
						(feature) => !SECRET_OPERATIONS.includes(feature),
					);
					return missing.length === 0
						? { kind: "full" }
						: { kind: "partial", missing };
				},
				estimateCost: () => ({
					marginalPrice: "0",
					sku: `${id}:secret`,
					unit: "secret",
					pricingStatus: "unknown",
				}),
			},
		],
		capabilityManifest: () => ({
			providerId: id,
			published: {
				"/.well-known/capability-manifest/index.json": JSON.stringify({
					providerId: id,
					ports: ["secretRef"],
				}),
			},
			capabilities: {
				capabilities: [
					{
						port: "secretRef",
						features: [...SECRET_OPERATIONS],
						regions: ["global"],
						providerService: facts.label,
						realizes: "reference",
						reference: facts.reference,
						workloadSignIn: facts.workloadSignIn,
					},
				],
			},
			cost: {
				facts: [
					{
						port: "secretRef",
						sku: `${id}:secret`,
						unit: "secret",
						marginalPrice: "0",
					},
				],
			},
		}),
	};
}
