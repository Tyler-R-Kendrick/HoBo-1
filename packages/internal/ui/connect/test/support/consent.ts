import type { ConnectStep, SecretStoreOption } from "../../src/steps.js";

export const stores: readonly SecretStoreOption[] = [
	{ id: "team-vault", label: "Team vault", signIn: "oidc", recommended: true },
	{
		id: "owner-vault",
		label: "Owner vault",
		signIn: "service-account",
		recommended: false,
	},
];
export function consent(provider: string): ConnectStep {
	return {
		kind: "provider-consent",
		provider,
		title: "Authorize this application",
		description: "Review the permissions",
		explanation: ["The workload reads the token through its configured store."],
		actionLabel: "Continue on Forge",
		confirm: "Opens the provider’s authorization screen.",
	};
}
