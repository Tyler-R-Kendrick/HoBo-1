import { sha256Digest } from "@hobo/cd-core/artifacts";
import type { ManagedRelease } from "../../src/_generated/cue/controller/types.js";

const hash = (s: string) => sha256Digest(Buffer.from(s));
const app = "shop";
const tenant = "local";
const credentialRef = "owner://NETLIFY_RELEASE";
export function configuration(
	id: string,
	evidence: string,
	issuedAt: number,
): ManagedRelease {
	const expiresAt = issuedAt + 90000;
	return {
		tenant,
		releaseId: id,
		memberKey: "web",
		credentialRef,
		stepId: "stage",
		os: "portable",
		arch: "universal",
		mediaType: "text/html",
		runtime: "static",
		predecessorId: "old",
		stateVersion: "1",
		approvalScope: "test",
		secretVersion: hash("version"),
		sourceEvidence: evidence,
		capabilityRevision: "v1",
		generation: 0,
		observedAt: issuedAt,
		expiresAt,
		policyDigest: hash("policy"),
		revision: "draft",
		healthSource: "probe",
		costMinor: 7,
		ceilingMinor: 8,
		currency: "USD",
		quote: { currency: "USD", costMinor: 7, reservedMinor: 7, expiresAt },
		windowOpen: true,
		rollbackHeld: true,
		target: {
			app,
			campId: "west",
			account: "team",
			project: "site",
			resourceId: "https://checkout.netlify.app",
			provider: "netlify",
			environment: "candidate",
		},
		dependencies: [
			{
				dependency: "api",
				supportedClients: { min: "1.0", max: "2.0" },
				oldestActiveClient: "1.0",
				proposedClient: "1.1",
				currentSchema: 1,
				proposedSchema: 1,
				migration: "none",
				compatibilityClosed: false,
				recoverySchema: { min: 1, max: 1 },
			},
		],
	};
}
