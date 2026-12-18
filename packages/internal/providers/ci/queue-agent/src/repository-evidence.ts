import type { GithubTransport } from "@hobo/ci-gh-actions";
import { z } from "zod";
import {
	type PullEvidence,
	readGithubPage,
	repositoryPath,
} from "./evidence.js";

const oid = z.string().regex(/^[0-9a-f]{40}$/);
const commit = z.object({ sha: oid, tree: z.object({ sha: oid }) });
const entry = z.object({
	path: z
		.string()
		.min(1)
		.max(255)
		.refine((s) => s !== "." && s !== "..")
		.regex(/^[^/\\\p{Cc}]+$/u),
	sha: oid,
	mode: z.string(),
	type: z.enum(["blob", "tree", "commit"]),
});
const tree = z.object({
	sha: oid,
	truncated: z.literal(false),
	tree: z.array(entry).max(5000),
});
const manifests = new Set([
	"package.json",
	"Cargo.toml",
	"go.mod",
	"pyproject.toml",
	"pnpm-workspace.yaml",
	"pom.xml",
	"Gemfile",
	"composer.json",
]);
type Reference = { path: string; sha: string };
const testFile =
	/(?:^|\/)(?:__tests__|tests?|spec)\/|(?:\.(?:test|spec)\.[cm]?[jt]sx?|_test\.(?:go|py))$/;

export async function collectRepositoryEvidence(
	api: GithubTransport,
	evidence: PullEvidence,
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	const { repository, baseSha, headSha, complete } = evidence.review;
	const { installationId, state, fork } = evidence;
	if (
		!complete ||
		state !== "open" ||
		fork ||
		!oid.safeParse(baseSha).success ||
		!oid.safeParse(headSha).success ||
		evidence.paths.length > 200
	)
		return;
	const paths = Array.from(new Set(evidence.paths)).sort();
	if (
		paths.some(
			(p) =>
				p.length > 512 ||
				p
					.split("/")
					.some((s) => !s || s === "." || s === ".." || /[\\\p{Cc}]/u.test(s)),
		)
	)
		return;
	const connection = { installationId, repository };
	const root = repositoryPath(connection);
	let remaining = 32;
	const cache = new Map<string, Map<string, z.infer<typeof entry>>>();
	async function read(path: string) {
		signal.throwIfAborted();
		if (--remaining < 0) throw new Error("repository context over limit");
		return readGithubPage(api, connection, `${root}/git/${path}`, signal);
	}
	async function load(sha: string) {
		const prior = cache.get(sha);
		if (prior) return prior;
		const data = tree.parse(await read(`trees/${sha}`));
		const entries = new Map(data.tree.map((row) => [row.path, row]));
		if (data.sha !== sha || entries.size !== data.tree.length)
			throw new Error("ambiguous tree");
		cache.set(sha, entries);
		return entries;
	}
	async function snapshot(revision: string) {
		const ref = commit.parse(await read(`commits/${revision}`));
		if (ref.sha !== revision) throw new Error("unbound commit");
		const pending = new Map([["", ref.tree.sha]]);
		const packages: Reference[] = [];
		const tests: Reference[] = [];
		const owners = new Map<string, string>();
		for (const [prefix, hash] of pending) {
			for (const item of (await load(hash)).values()) {
				const path = prefix + item.path;
				if (item.type === "tree") {
					if (item.mode !== "040000") throw new Error("invalid tree mode");
					if (
						path === ".github" ||
						path === "docs" ||
						paths.some((p) => p.startsWith(`${path}/`))
					)
						pending.set(`${path}/`, item.sha);
					continue;
				}
				if (item.type !== "blob" || !["100644", "100755"].includes(item.mode))
					continue;
				if (item.path === "CODEOWNERS") owners.set(path, item.sha);
				if (
					manifests.has(item.path) &&
					(!prefix || paths.some((p) => p.startsWith(prefix)))
				)
					packages.push({ path, sha: item.sha });
				if (paths.includes(path) && testFile.test(path))
					tests.push({ path, sha: item.sha });
			}
		}
		const path = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"].find(
			(p) => owners.has(p),
		);
		const order = (a: Reference, b: Reference) =>
			a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
		return {
			revision,
			ownership: path ? { path, sha: owners.get(path) } : null,
			manifests: packages.sort(order),
			changedTests: tests.sort(order),
		};
	}
	try {
		const base = await snapshot(baseSha);
		const head = await snapshot(headSha);
		signal.throwIfAborted();
		return { repository, installationId, base, head };
	} catch {
		signal.throwIfAborted();
		return;
	}
}
