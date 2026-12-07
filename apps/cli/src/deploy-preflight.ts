import { must } from "@hobo/core/total-access";
import { isJsonString } from "./json.js";

export type DeployBackend = "cloudflare" | "vercel" | "in-memory";

export type DeployLane = "resolver" | "in-memory";

export interface DeployTargetDescription {
	readonly backend: DeployBackend;

	readonly live: boolean;

	readonly lane: DeployLane;

	readonly summary: string;

	readonly activate: readonly {
		readonly backend: DeployBackend;
		readonly missing: readonly string[];
	}[];
}

const has = (env: Record<string, string | undefined>, key: string): boolean =>
	isJsonString(env[key]) && must(env[key]).length > 0;

export function describeDeployTarget(
	env: Record<string, string | undefined> = process.env,
): DeployTargetDescription {
	const cloudflareToken = has(env, "CLOUDFLARE_API_TOKEN");
	const cloudflareAccount = has(env, "CLOUDFLARE_ACCOUNT_ID");
	const vercelToken = has(env, "VERCEL_TOKEN");

	if (cloudflareToken && cloudflareAccount) {
		return {
			backend: "cloudflare",
			lane: "resolver",
			live: true,
			summary:
				"Cloud target: Cloudflare via the direct-HTTP resolver plane. Provider effects require a configured authoritative hosting budget, verified credential scope and native liability evidence.",
			activate: [],
		};
	}
	if (vercelToken) {
		return {
			backend: "vercel",
			lane: "resolver",
			live: true,
			summary:
				"Cloud target: Vercel via the direct-HTTP resolver plane. Provider effects require a configured authoritative hosting budget, verified credential scope and native liability evidence.",
			activate: [],
		};
	}

	const cloudflareMissing: string[] = [];
	if (!cloudflareToken) cloudflareMissing.push("CLOUDFLARE_API_TOKEN");
	if (!cloudflareAccount) cloudflareMissing.push("CLOUDFLARE_ACCOUNT_ID");

	return {
		backend: "in-memory",
		lane: "in-memory",
		live: false,
		summary:
			"No cloud credential present — `hobo up` runs the in-memory lane. Set one of the options below to deploy for real.",
		activate: [
			{ backend: "vercel", missing: ["VERCEL_TOKEN"] },
			{ backend: "cloudflare", missing: cloudflareMissing },
		],
	};
}
