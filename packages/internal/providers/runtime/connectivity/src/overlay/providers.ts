import type { OverlayNetwork } from "@hobo/core";
import { createNetbirdOverlay } from "./netbird.js";
import { createTailscaleOverlay } from "./tailscale.js";

export const networkOverlayFactories: ReadonlyMap<
	string,
	() => OverlayNetwork
> = new Map<string, () => OverlayNetwork>([
	["tailscale", createTailscaleOverlay],
	["netbird", createNetbirdOverlay],
]);
export const OVERLAY_PROVIDERS = ["tailscale", "netbird", "wireguard"] as const;
