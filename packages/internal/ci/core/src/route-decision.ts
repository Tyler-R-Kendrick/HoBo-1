import type { decideDispatch } from "@hobo/economics-dispatcher";
import type { Offer, SandboxAllowance } from "./_generated/ci_pb.js";

export function ciRouteFromDecision(
	decision: ReturnType<typeof decideDispatch>,
	eligible: readonly {
		offer: Offer;
		reservedFree: number;
		paid: number;
		sandboxReservedAllowance?: SandboxAllowance | undefined;
	}[],
	minutes: number,
	requiresNativeBound: boolean,
) {
	if (!decision.ok) return undefined;
	const selected = eligible.find(
		(candidate) => candidate.offer.id === decision.selectedProvider,
	);
	if (!selected) throw new Error("dispatcher selected an unregistered offer");
	return {
		offer: selected.offer,
		minutes,
		freeMinutes: selected.reservedFree,
		paidMicros: selected.paid,
		sandboxReservedAllowance: selected.sandboxReservedAllowance,
		decision: decision.dispatchEvent,
		requiresNativeBound,
	};
}
