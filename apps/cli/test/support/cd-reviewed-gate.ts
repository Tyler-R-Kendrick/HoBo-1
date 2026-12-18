import type { CdContext, Digest } from "@hobo/cd-core";
import { parseDigest } from "@hobo/cd-core/artifacts";
import type { ReleaseCohort } from "@hobo/cd-core/compose";
import type { ReleaseCutover } from "../../src/cd-release-cutover.js";

export type GateRequest = Readonly<{
	cohort: ReleaseCohort;
	version: number;
	action: "stop" | "compare" | "shadow" | "enable" | "resume" | "worker";
	comparison?: Digest;
}>;

function refused(): never {
	throw new Error("The reviewed Yard writer gate is unavailable.");
}

export async function activateYardGate(
	gate: ReleaseCutover,
	cohort: ReleaseCohort,
	initial: number,
	authenticateAdministrator: () => Promise<CdContext>,
	ownerApproval: (request: GateRequest) => Promise<string | undefined>,
) {
	let version = initial;
	async function change(
		action: "stop" | "shadow" | "enable" | "resume",
		comparison?: Digest,
	) {
		const request = {
			cohort,
			version,
			action,
			...(comparison && { comparison }),
		};
		const proof = await ownerApproval(structuredClone(request));
		const approval = proof && parseDigest(proof);
		if (!approval) return refused();
		const result = await gate.administer(
			{ ...request, approval },
			await authenticateAdministrator(),
		);
		if (!result.ok || result.value.version !== version + 1) return refused();
		version = result.value.version;
	}
	if (initial) await change("stop");
	const request = { cohort, version, action: "compare" as const };
	await ownerApproval(structuredClone(request));
	const viewed = await gate.administer(
		request,
		await authenticateAdministrator(),
	);
	if (
		!viewed.ok ||
		!("canEnable" in viewed.value) ||
		!viewed.value.canEnable ||
		!viewed.value.comparison
	)
		return refused();
	const { comparison } = viewed.value;
	if (!initial) await change("shadow", comparison);
	await change(initial ? "resume" : "enable", comparison);
	await ownerApproval(
		structuredClone({ cohort, version, action: "worker", comparison }),
	);
	return version;
}
