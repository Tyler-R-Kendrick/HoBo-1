import { expect, it } from "vitest";
import type { PullEvidence } from "../src/evidence.js";
import { collectRepositoryEvidence } from "../src/relay.js";

const baseSha = "a".repeat(40),
	headSha = "b".repeat(40),
	root = "c".repeat(40),
	child = "d".repeat(40);
const evidence: PullEvidence = {
	installationId: 24,
	state: "open",
	fork: false,
	updatedAt: "today",
	paths: ["unit.test.ts"],
	review: {
		repository: "acme/app",
		number: 3,
		baseSha,
		headSha,
		complete: true,
		files: [],
	},
};
const signal = new AbortController().signal;
const blob = (path: string, mode = "100644") => ({
	path,
	sha: child,
	mode,
	type: "blob",
});
const dir = (path: string, sha: string) => ({
	path,
	sha,
	type: "tree",
	mode: "040000",
});
type TreePage = {
	sha: string;
	truncated: boolean;
	tree: ReturnType<typeof blob>[];
};
function fixture(transform: (sha: string) => TreePage | null) {
	const calls: string[] = [];
	const api = {
		async request(id: number, path: string, method: string) {
			calls.push([id, method, path].join(" "));
			const sha = path.split("/").at(-1);
			if (!sha) throw new Error("missing revision");
			return Response.json(
				path.includes("/commits/")
					? { sha, tree: { sha: root } }
					: transform(sha),
			);
		},
	};
	return { calls, api };
}
it("pins both commits, reuses matching trees and excludes symlinks and unrelated trees", async () => {
	const { calls, api } = fixture((sha) => ({
		sha,
		truncated: false,
		tree:
			sha === root
				? [
						blob("CODEOWNERS"),
						dir(".github", child),
						dir("unused", baseSha),
						blob("Cargo.toml", "120000"),
						blob("package.json"),
						blob("unit.test.ts"),
					]
				: [{ ...blob("CODEOWNERS"), sha: headSha }],
	}));
	const result = await collectRepositoryEvidence(api, evidence, signal);
	expect(result?.base).toEqual({
		revision: baseSha,
		ownership: { path: ".github/CODEOWNERS", sha: headSha },
		manifests: [{ path: "package.json", sha: child }],
		changedTests: [{ path: "unit.test.ts", sha: child }],
	});
	expect(result?.head).toEqual({ ...result?.base, revision: headSha });
	expect(calls).toEqual(
		[
			`commits/${baseSha}`,
			`trees/${root}`,
			`trees/${child}`,
			`commits/${headSha}`,
		].map((p) => `24 GET /repos/acme/app/git/${p}`),
	);
});
it("withholds ambiguous or partial results", async () => {
	for (const data of [
		{ truncated: true },
		{ sha: child },
		{ tree: [blob("..")] },
		{ tree: [blob("x"), blob("x")] },
	]) {
		const { api } = fixture((sha) => ({
			sha,
			truncated: false,
			tree: [],
			...data,
		}));
		expect(
			await collectRepositoryEvidence(api, evidence, signal),
		).toBeUndefined();
	}
});
it("does no reads for untrusted or incomplete snapshots and propagates cancellation", async () => {
	const { calls, api } = fixture(() => null);
	for (const patch of [
		{ fork: true },
		{ paths: ["a/../b"] },
		{ review: { ...evidence.review, complete: false } },
	]) {
		expect(
			await collectRepositoryEvidence(api, { ...evidence, ...patch }, signal),
		).toBeUndefined();
	}
	await expect(
		collectRepositoryEvidence(api, evidence, AbortSignal.abort()),
	).rejects.toThrow();
	expect(calls).toEqual([]);
});
it("caps requests without returning a partial snapshot", async () => {
	let n = 0;
	const { calls, api } = fixture((sha) => ({
		sha,
		truncated: false,
		tree: [dir("a", String(++n).padStart(40, "0"))],
	}));
	expect(
		await collectRepositoryEvidence(
			api,
			{ ...evidence, paths: [`${"a/".repeat(40)}package.json`] },
			signal,
		),
	).toBeUndefined();
	expect(calls).toHaveLength(32);
});
