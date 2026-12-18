import { rootCertificates } from "node:tls";

import { expect, it } from "vitest";

import { trustContext } from "../src/egress.js";

it("reuses the secure context built for a trust bundle it still holds", () => {
	const bundle = [rootCertificates[0] ?? ""];
	expect(trustContext(bundle)).toBe(trustContext([...bundle]));
});

it("forgets the least recently used trust bundle once it holds its limit", () => {
	const first = [rootCertificates[1] ?? ""];
	const kept = [rootCertificates[2] ?? ""];
	const firstContext = trustContext(first);
	const keptContext = trustContext(kept);
	for (const certificate of rootCertificates.slice(3, 40)) {
		trustContext(kept);
		trustContext([certificate]);
	}
	expect(trustContext(kept)).toBe(keptContext);
	expect(trustContext(first)).not.toBe(firstContext);
});
