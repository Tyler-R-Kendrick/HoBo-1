import { expect, it } from "vitest";
import { checkUpgrade } from "../src/upgrade-preflight.mts";

const current = "a".repeat(40);
const good = {
	current,
	candidate: "b".repeat(40),
	architecture: "x64",
	hostArchitecture: "x64",
	validUntil: "2026-12-17T00:00:00.000Z",
	archiveRevision: current,
	restoreVerified: true,
	availableBytes: "100",
	requiredBytes: "100",
};
const now = Date.parse("2026-12-16T00:00:00.000Z");

it("qualifies a canary only while exact revision, restore and capacity evidence is present", () => {
	expect(checkUpgrade(good, now)).toEqual({
		readyForIsolatedCanary: true,
		reasons: [],
	});
	for (const [input, reason] of [
		[{ candidate: current }, "distinct-pinned-revisions-required"],
		[{ architecture: "arm64" }, "incompatible-architecture"],
		[{ validUntil: new Date(now).toISOString() }, "bundle-expired-or-undated"],
		[{ archiveRevision: "c".repeat(40) }, "verified-matching-archive-required"],
		[{ restoreVerified: false }, "verified-matching-archive-required"],
		[{ availableBytes: "99" }, "insufficient-or-unknown-disk"],
	] as const) {
		expect(checkUpgrade({ ...good, ...input }, now)).toEqual({
			readyForIsolatedCanary: false,
			reasons: [reason],
		});
	}
});
