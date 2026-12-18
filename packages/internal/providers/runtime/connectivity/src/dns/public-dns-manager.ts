import { createPublicDnsManager as createDnsManager } from "@hobo/fleet-network";

const DEFAULT_GATEWAY_SUFFIXES = [
	".ts.net",
	".tailscale.com",
	".cloudflareaccess.com",
	".cfargotunnel.com",
	".netbird.selfhosted",
	".nb.local",
] as const;

export function createPublicDnsManager(
	options: Parameters<typeof createDnsManager>[0],
): ReturnType<typeof createDnsManager> {
	return createDnsManager({
		...options,
		config: {
			...options.config,
			allowedGatewaySuffixes:
				options.config.allowedGatewaySuffixes ?? DEFAULT_GATEWAY_SUFFIXES,
		},
	});
}
