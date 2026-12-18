import { RELEASE_ACTION_REASONS } from "@hobo/cd-core/service";
import { expect, it } from "vitest";
import { runCdReleaseCommand } from "../src/cd-release-cli.js";

it("rejects ambiguous flags and mismatched receipts without falling back to a write", async () => {
	const digest = (digit: string) => `sha256:${digit.repeat(64)}`;
	const target = digest("1");
	const release = digest("2");
	const args = [
		"actions",
		"propose",
		"--app",
		"shop",
		"--subject-id",
		release,
		"--target-id",
		target,
		"--expected-generation",
		"0",
		"--reason",
		"Review",
		"--preview",
		"--json",
	];
	const origin = "https://operator.example.test";
	const attempts: string[] = [];
	const run = (evidenceRefs: string[], extra: string[] = []) =>
		runCdReleaseCommand([...args, ...extra], {
			cwd: "/yard",
			env: {},
			credentials: {
				resolve: async () => ({
					token: JSON.stringify({ origin, token: "author" }),
				}),
			},
			fetch: async (input, init) => {
				const req = new Request(input, init);
				attempts.push(`${req.method} ${req.url}`);
				return Response.json({
					v: 1,
					decision: "inspected",
					reason: "INSPECTED",
					observedAt: 10,
					remediation: RELEASE_ACTION_REASONS.INSPECTED[1],
					app: "shop",
					subjectId: release,
					evidenceRefs,
				});
			},
		});
	const refs = [
		digest("3"),
		digest("4"),
		target,
		digest("5"),
		digest("6"),
		digest("7"),
	];
	for (const extra of [
		["--reviewed"],
		["--idempotency-key", "write"],
		["--preview"],
	])
		expect((await run(refs, extra)).exitCode).toBe(1);
	expect(attempts).toEqual([]);
	for (const broken of [
		refs.slice(0, 5),
		refs.map((r) => (r === target ? digest("9") : r)),
	]) {
		const response = await run(broken);
		expect(response.exitCode).toBe(1);
		expect(response.stdout).not.toContain(digest("3"));
	}
	expect((await run(refs)).exitCode).toBe(0);
	expect(attempts).toEqual(
		Array(3).fill(`POST ${origin}/v1/cd/actions/preview-proposal`),
	);
});
