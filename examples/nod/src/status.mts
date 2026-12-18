import { nodPort, ready } from "./ingress.mts";

export async function localNodStatus(port = nodPort) {
	const observedAt = new Date().toISOString();
	const signInChallenge = await ready(port).catch(() => undefined);
	return {
		observedAt,
		ownerAccess: "unverified",
		model: "unverified",
		...(signInChallenge === undefined
			? {
					status: "unknown",
					reason: "host-not-reachable",
					next: "Check whether the local installation is running, then check status again.",
				}
			: signInChallenge
				? {
						status: "ready-for-sign-in",
						reason: "sign-in-challenge",
						next: "Open Nod on this computer and sign in through its own interface.",
					}
				: {
						status: "degraded",
						reason: "unexpected-session-response",
						next: "Check the startup and health instructions for the local Nod service.",
					}),
	} as const;
}

if (import.meta.main) {
	const report = await localNodStatus();
	console.log(`Nod local status: ${report.status} (${report.reason})`);
	console.log(`Observed: ${report.observedAt}`);
	console.log(`Sign-in and model connection: ${report.ownerAccess}`);
	console.log(report.next);
}
