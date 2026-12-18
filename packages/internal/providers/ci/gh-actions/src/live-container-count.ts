import type { Lease } from "@hobo/ci-core";

const LIVE_BOX_CONTAINER_STATES = new Set([
	"dispatching",
	"dispatched",
	"claiming",
	"running",
	"uncertain",
]);

export function countLiveBoxContainers(leases: readonly Lease[]): number {
	return leases.filter(
		(lease) =>
			lease.provider === "hobo-box-worker" &&
			LIVE_BOX_CONTAINER_STATES.has(lease.state),
	).length;
}

export function localWorkerFreeSlots(
	launchSlots: number,
	leases: readonly Lease[],
): number {
	return Math.max(0, launchSlots - countLiveBoxContainers(leases));
}
