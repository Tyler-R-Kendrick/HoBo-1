import type { JsonValue } from "../../json-inspect.js";
export const apps = ["todo", "hello", "agent", "workerd", "native"] as const;
export type App = (typeof apps)[number];
export type Relay = "gateway" | "sandbox";
export type Workload = App | Relay;
export function isApp(value: JsonValue | undefined): value is App {
	return apps.some((app) => app === value);
}
export function hasList(kind: string) {
	return kind === "agent" || kind === "todo";
}
export function staticSite(kind: Workload) {
	return isApp(kind) && kind !== "workerd";
}
export const providers = ["cloudflare", "netlify"] as const;
export type Provider = (typeof providers)[number];
export const PROVIDERS = {
	cloudflare: {
		label: "Cloudflare",
		claimHost: "dash.cloudflare.com",
		siteSuffix: ".workers.dev",
		claimPhrase: "Claim before",
	},
	netlify: {
		label: "Netlify",
		claimHost: "app.netlify.com",
		siteSuffix: ".netlify.app",
		claimPhrase: "Claim by about",
	},
} as const satisfies Record<
	Provider,
	{ label: string; claimHost: string; siteSuffix: string; claimPhrase: string }
>;
export function isProvider(value: JsonValue | undefined): value is Provider {
	return providers.some((provider) => provider === value);
}

export interface Copy {
	id: string;
	kind: Workload;
	provider: Provider;
	expiresAt: string;
	verified: boolean;
	encrypted?: boolean;
	url?: string;
	error?: string;
}

export function trustedURL(raw: string, provider: Provider, claim: boolean) {
	const url = new URL(raw);
	const valid = claim
		? url.hostname === PROVIDERS[provider].claimHost
		: url.hostname.endsWith(PROVIDERS[provider].siteSuffix);
	if (
		!valid ||
		url.protocol !== "https:" ||
		url.port ||
		url.username ||
		url.password
	) {
		throw new Error("The provider returned an unexpected address.");
	}
	return url.href;
}
