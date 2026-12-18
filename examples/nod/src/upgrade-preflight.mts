import { parseArgs } from "node:util";

type UpgradeEvidence = {
	current?: string;
	candidate?: string;
	architecture?: string;
	hostArchitecture: string;
	validUntil?: string;
	archiveRevision?: string;
	restoreVerified?: boolean;
	availableBytes?: string;
	requiredBytes?: string;
};

export function checkUpgrade(evidence: UpgradeEvidence, now: number) {
	const revision = /^[a-f0-9]{40}$/u;
	const current = evidence.current ?? "";
	const candidate = evidence.candidate ?? "";
	const reasons = [];
	if (
		!revision.test(current) ||
		!revision.test(candidate) ||
		current === candidate
	) {
		reasons.push("distinct-pinned-revisions-required");
	}
	if (
		!evidence.architecture ||
		evidence.architecture !== evidence.hostArchitecture
	) {
		reasons.push("incompatible-architecture");
	}
	const expiration = Date.parse(evidence.validUntil ?? "");
	if (
		!Number.isFinite(expiration) ||
		expiration <= now ||
		new Date(expiration).toISOString() !== evidence.validUntil
	) {
		reasons.push("bundle-expired-or-undated");
	}
	if (
		!revision.test(current) ||
		evidence.archiveRevision !== current ||
		!evidence.restoreVerified
	) {
		reasons.push("verified-matching-archive-required");
	}
	const byteCount = /^(0|[1-9][0-9]{0,19})$/u;
	const available = evidence.availableBytes ?? "";
	const required = evidence.requiredBytes ?? "";
	if (
		!byteCount.test(available) ||
		!byteCount.test(required) ||
		required === "0" ||
		BigInt(available) < BigInt(required)
	) {
		reasons.push("insufficient-or-unknown-disk");
	}
	return { readyForIsolatedCanary: reasons.length === 0, reasons };
}

if (import.meta.main) {
	const { values } = parseArgs({
		options: {
			current: { type: "string" },
			candidate: { type: "string" },
			architecture: { type: "string" },
			validUntil: { type: "string" },
			archiveRevision: { type: "string" },
			restoreVerified: { type: "boolean" },
			availableBytes: { type: "string" },
			requiredBytes: { type: "string" },
		},
	});
	const plan = checkUpgrade(
		{ ...values, hostArchitecture: process.arch },
		Date.now(),
	);
	console.log(
		plan.readyForIsolatedCanary
			? "The supplied evidence passed preflight for an isolated Nod canary."
			: `Nod upgrade preflight blocked: ${plan.reasons.join(", ")}.`,
	);
	process.exitCode = plan.readyForIsolatedCanary ? 0 : 1;
}
