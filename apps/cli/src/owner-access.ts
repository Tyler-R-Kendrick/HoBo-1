import type { TrustedVault } from "@hobo-labs/core";
import type { OwnerStoreLabel } from "./owner-store-session.js";

type Settings = Readonly<Record<string, string>>;

export function reusableAccess(
	label: OwnerStoreLabel | undefined,
	settings: Settings,
	source: TrustedVault,
) {
	const provider = settings.HOBO_SECRET_STORE;
	const fields = ["HOBO_SECRET_STORE"];
	const credentials: string[] = [];
	if (label === "Bitwarden" && provider === "bitwarden") {
		fields.push(
			"BWS_SERVER",
			"BITWARDEN_SERVER_URL",
			"BWS_ORGANIZATION_ID",
			"BITWARDEN_STORAGE",
			"BITWARDEN_DEVICE_ID",
		);
		if (settings.BITWARDEN_STORAGE === "vault") {
			fields.push("BITWARDEN_COLLECTION_ID");
			credentials.push("BW_CLIENTID", "BW_CLIENTSECRET", "BITWARDEN_ORG_KEY");
		} else {
			fields.push("BWS_PROJECT_ID");
			credentials.push("BWS_ACCESS_TOKEN");
		}
	} else if (label === "1Password" && provider === "1password") {
		fields.push(
			"OP_ACCOUNT",
			"OP_CONNECT_HOST",
			"OP_VAULT_ID",
			"OP_SERVICE_ACCOUNT_EXPIRES_AT",
		);
		credentials.push(
			settings.OP_CONNECT_HOST
				? "OP_CONNECT_TOKEN"
				: "OP_SERVICE_ACCOUNT_TOKEN",
		);
	} else if (label === "Infisical" && provider === "infisical") {
		if (settings.INFISICAL_SECRET_PATH || settings.INFISICAL_IDENTITY_ID)
			return;
		fields.push(
			"INFISICAL_PROJECT_ID",
			"INFISICAL_ENVIRONMENT",
			"INFISICAL_SITE_URL",
		);
		credentials.push("INFISICAL_TOKEN");
	} else return;
	if (!credentials.every((name) => source.has(name))) return;
	return {
		settings: Object.fromEntries(
			Object.entries(settings).filter(([name]) => fields.includes(name)),
		),
		seed(target: TrustedVault) {
			for (const name of credentials) {
				const value = source.reveal(name);
				if (value === undefined) throw Error("Owner access ended.");
				target.put(name, value);
			}
		},
	};
}
