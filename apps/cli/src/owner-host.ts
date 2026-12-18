import type { BitwardenBinding } from "@hobo/relay/preflight";
import { createBitwardenRelayHost } from "./bitwarden-host.js";
import { composeHoboMcp as compose } from "./mcp-serve.js";

export function composeHoboMcp(
	options: Omit<
		Parameters<typeof compose>[0],
		"bitwardenRelay" | "ephemeralOwner" | "delegatedCd"
	> & { readonly bitwardenRelay: BitwardenBinding },
) {
	return compose({
		...options,
		bitwardenRelay: createBitwardenRelayHost(options.bitwardenRelay),
	});
}
