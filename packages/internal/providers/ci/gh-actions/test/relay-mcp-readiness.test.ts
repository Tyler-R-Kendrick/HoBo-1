import { expect, it, vi } from "vitest";
import { checkRelayMcp } from "../src/relay-mcp-readiness.js";

const origin = "https://relay.example";
it.each([
	[401, "invalid-credentials"],
	[403, "forbidden"],
	[404, "missing-mount"],
	[503, "unconfigured"],
] as const)("distinguishes %i", async (status, expected) => {
	const send = vi.fn(async () => new Response(null, { status }));
	expect(
		await checkRelayMcp({ origin, accountBearer: "test", fetch: send }),
	).toBe(expected);
});
it("sends nothing for ambiguous origins or cancelled probes", async () => {
	const send = vi.fn(async () => new Response(null, { status: 200 }));
	for (const invalid of [
		`${origin}/path`,
		"http://relay.example",
		"https://other@relay.example",
	]) {
		expect(await checkRelayMcp({ origin: invalid, fetch: send })).toBe(
			"invalid-origin",
		);
	}
	expect(
		await checkRelayMcp({ origin, signal: AbortSignal.abort(), fetch: send }),
	).toBe("cancelled");
	expect(send).not.toHaveBeenCalled();
});
