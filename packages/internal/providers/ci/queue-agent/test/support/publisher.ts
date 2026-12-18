import type { EngineeringIntent } from "../../src/engineering.js";
import { digest } from "../../src/publication.js";

export function publisher(intent: EngineeringIntent, action: string) {
	const tenant = String(intent.installation);
	const { policy, target, revision, intentDigest } = intent;
	const taskDigest = "1".repeat(64),
		evidenceDigest = "2".repeat(64),
		proposalDigest = "3".repeat(64);
	const operationDigest = digest([
		tenant,
		target,
		revision,
		action,
		intentDigest,
	]);
	const role = "ci-publisher";
	return {
		input: {
			role: { role, profile: "operation" },
			task: { role, tenant, policy, target, revision },
			proposal: {
				action,
				taskDigest,
				evidenceDigest,
				intentDigest,
				expiresAt: 100,
			},
			decision: { policy, proposalDigest, decision: "approve", expiresAt: 100 },
		},
		reservation: {
			state: "reserved",
			taskDigest,
			evidenceDigest,
			proposalDigest,
			operationDigest,
			policy,
			leaseUntil: 100,
		},
	};
}
