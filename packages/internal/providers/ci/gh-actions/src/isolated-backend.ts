import type { Offer } from "@hobo/ci-core";
import { isIsolatedProvider } from "./runner-tiers.js";

export function isSandboxOffer(
	offer: Pick<Offer, "provider" | "backend">,
): boolean {
	return offer.provider === "vercel" && offer.backend === "sandbox";
}

export function isIsolatedContainerOffer(
	offer: Pick<Offer, "provider" | "backend" | "runsOn">,
): boolean {
	return isIsolatedProvider(offer.provider, offer.backend, offer.runsOn);
}

export function isIsolatedHostOffer(
	offer: Pick<Offer, "provider" | "backend" | "runsOn">,
): boolean {
	return isSandboxOffer(offer) || isIsolatedContainerOffer(offer);
}
