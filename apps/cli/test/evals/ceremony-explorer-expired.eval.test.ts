import { describe, expect, it, vi } from "vitest";

import {
	exhaustive,
	explore,
	explorerEnvironment,
} from "./support/ceremony-explorer.js";

const environment = explorerEnvironment({
	stub: (name, value) => vi.stubEnv(name, value),
	unstub: () => vi.unstubAllEnvs(),
	env: process.env,
});

describe("EVAL ceremony explorer with an Infisical session that expires before use", () => {
	it("all 24 owner schedules preserve safety and reach the frontier unless the owner denies Vercel", async () => {
		const failures = await explore(exhaustive("expired"), environment);
		for (const failure of failures) process.stderr.write(`GROUP ${failure}\n`);
		expect(failures).toEqual([]);
	}, 600_000);
});
