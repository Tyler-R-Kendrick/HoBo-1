import { describe, expect, it } from "vitest";

import {
	hashManifest,
	parseOrReject,
	sampleManifestRecord,
} from "../../src/index.js";

describe("equivalent manifests produce equivalent normalized plans", () => {
	it("every resource insertion order keeps the canonical hash", () => {
		const ids = ["db", "api", "site"];
		const expected = hashManifest(sampleManifestRecord(ids));
		for (const first of ids) {
			for (const second of ids) {
				if (first === second) continue;
				const rest = ids.filter((id) => id !== first && id !== second);
				expect(
					hashManifest(sampleManifestRecord([first, second, ...rest])),
				).toBe(expected);
			}
		}
	});

	it("unknown top-level keys do not change the canonical hash", () => {
		const base = sampleManifestRecord(["db", "api", "site"]);
		expect(hashManifest({ ...base, extra: 1, note: "ignored" })).toBe(
			hashManifest(base),
		);
	});

	it("rejects polluted or untyped documents fail-closed", () => {
		expect(parseOrReject({ __proto__: { admin: true } })).toBe("rejected");
		expect(parseOrReject({ schema: "nope" })).toBe("rejected");
		expect(parseOrReject(sampleManifestRecord())).not.toBe("rejected");
	});
});
