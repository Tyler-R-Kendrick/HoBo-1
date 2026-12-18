import {
	createRoute53DnsProvider,
	type Route53DnsProviderOptions,
} from "@hobo/cloud-aws/route53";
import { createCloudflareDnsProvider } from "@hobo/cloud-cloudflare/dns";
import type { DnsProvider } from "@hobo/core";

export * from "@hobo/cloud-aws/route53";
export function createDnsProviderFromConfig(input: {
	readonly kind: string;
	readonly providers?: ReadonlyMap<string, () => DnsProvider>;
	readonly credentials?: Readonly<Record<string, string>>;
	readonly zoneId?: string;
	readonly fetchImpl?: typeof fetch;
	readonly signRequest?: Route53DnsProviderOptions["signRequest"];
	readonly allowUnsigned?: boolean;
}): DnsProvider {
	const custom = input.providers?.get(input.kind);
	if (custom) return custom();
	const creds = input.credentials ?? {};
	if (input.kind === "cloudflare") {
		const token = creds.apiToken ?? creds.CLOUDFLARE_API_TOKEN ?? "";
		if (!token) {
			throw new Error("cloudflare provider requires credentials.apiToken");
		}
		return createCloudflareDnsProvider({
			apiToken: token,
			...(creds.zoneId || input.zoneId
				? { zoneId: creds.zoneId ?? input.zoneId }
				: undefined),
			...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : undefined),
		});
	}
	if (input.kind === "route53") {
		const accessKeyId = creds.accessKeyId ?? creds.AWS_ACCESS_KEY_ID ?? "";
		const secretAccessKey =
			creds.secretAccessKey ?? creds.AWS_SECRET_ACCESS_KEY ?? "";
		if (!accessKeyId || !secretAccessKey) {
			throw new Error(
				"route53 provider requires credentials.accessKeyId and secretAccessKey",
			);
		}
		return createRoute53DnsProvider({
			accessKeyId,
			secretAccessKey,
			...(creds.sessionToken || creds.AWS_SESSION_TOKEN
				? {
						sessionToken: creds.sessionToken ?? creds.AWS_SESSION_TOKEN,
					}
				: undefined),
			...(creds.region ? { region: creds.region } : undefined),
			...(creds.hostedZoneId || input.zoneId
				? { hostedZoneId: creds.hostedZoneId ?? input.zoneId }
				: undefined),
			...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : undefined),
			...(input.signRequest ? { signRequest: input.signRequest } : undefined),
			allowUnsigned: input.allowUnsigned === true,
		});
	}
	throw new Error(
		`createDnsProviderFromConfig: unsupported kind ${input.kind}`,
	);
}
