import type { ConnectStep, SecretStoreOption } from "@hobo/ui-connect";

export const DEFAULT_SECRET_STORES: readonly SecretStoreOption[] =
	Object.freeze([
		Object.freeze({
			id: "infisical",
			label: "Infisical Cloud",
			signIn: "oidc",
			recommended: true,
		}),
		Object.freeze({
			id: "1password",
			label: "1Password",
			signIn: "service-account",
			recommended: false,
		}),
		Object.freeze({
			id: "bitwarden",
			label: "Bitwarden Secrets Manager",
			signIn: "service-account",
			recommended: false,
		}),
	] as const satisfies readonly SecretStoreOption[]);

export const GITHUB_APP_FORM_ORIGIN = "https://github.com";

export function githubConsent(
	appName: string,
	owner: string,
	store: string,
): ConnectStep {
	return {
		kind: "provider-consent",
		provider: "github",
		providerLabel: "GitHub",
		title: `Create ${appName}`,
		description: "GitHub registers the App from a manifest HoBo reviewed",
		explanation: [
			`GitHub will ask you to confirm an App owned by ${owner} with the permissions and events HoBo CI needs.`,
			`When you confirm, GitHub returns its credentials once, and HoBo stores them in ${store} before this page says anything else.`,
		],
		actionLabel: "Continue on GitHub",
		confirm: `Opens GitHub to create the ${appName} App owned by ${owner}.`,
	};
}

export function vercelConsent(
	team: string | undefined,
	store: string,
): ConnectStep {
	return {
		kind: "provider-consent",
		provider: "vercel",
		providerLabel: "Vercel",
		title: "Authorize HoBo on Vercel",
		description: "Vercel asks you to install HoBo CD",
		explanation: [
			`Vercel will ask you to allow HoBo CD to manage projects${team === undefined ? "" : ` in the team ${team}`}.`,
			`The access it grants is stored in ${store}; the Vercel junction reads the token for each convergence.`,
		],
		actionLabel: "Continue on Vercel",
		confirm: "Opens Vercel to install HoBo CD on your account or team.",
	};
}
