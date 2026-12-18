import type { GithubTransport } from "@hobo/ci-gh-actions";
import { z } from "zod";
import type { RelayConnection } from "./relay.js";

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const path = z
	.string()
	.min(1)
	.max(512)
	.regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\\\p{Cc}]+$/u);
const ref = z.object({
	sha,
	repo: z.object({ full_name: z.string() }).nullable(),
});
const pull = z.object({
	number: z.int().positive(),
	base: ref,
	head: ref,
	draft: z.boolean(),
	state: z.enum(["open", "closed"]),
	merged: z.boolean(),
	changed_files: z.int().nonnegative(),
	updated_at: z.string().max(64),
});
const file = z.object({
	filename: path,
	previous_filename: path.optional(),
	status: z.enum([
		"added",
		"removed",
		"modified",
		"renamed",
		"copied",
		"changed",
		"unchanged",
	]),
	additions: z.int().nonnegative(),
	deletions: z.int().nonnegative(),
	patch: z.string().optional(),
});
type EvidenceDocument =
	| z.infer<typeof pull>
	| z.infer<typeof file>[]
	| { number: number }[];
export type EvidenceRead = (
	connection: RelayConnection,
	path: string,
	signal: AbortSignal,
) => Promise<EvidenceDocument>;
export type PullEvidence = NonNullable<
	Awaited<ReturnType<typeof collectPullEvidence>>
>;

function addedLines(change: z.infer<typeof file>) {
	const lines: { line: number; text: string }[] = [];
	if (!change.patch)
		return change.additions === 0 && change.deletions === 0 ? lines : undefined;
	if (Buffer.byteLength(change.patch) > 131072) return;
	let next = 0;
	let deleted = 0;
	let oldLeft = 0;
	let newLeft = 0;
	const parts = change.patch.split("\n");
	if (parts.at(-1) === "") parts.pop();
	for (const part of parts) {
		const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(part);
		if (hunk) {
			if (oldLeft || newLeft || Number(hunk[2]) < next) return;
			oldLeft = Number(hunk[1] ?? 1);
			next = Number(hunk[2]);
			newLeft = Number(hunk[3] ?? 1);
			continue;
		}
		if (part === "\\ No newline at end of file") continue;
		if (part.startsWith("-")) {
			deleted++;
			oldLeft--;
		} else if (part.startsWith(" ")) {
			oldLeft--;
			newLeft--;
			next++;
		} else if (part.startsWith("+")) {
			const text = part.slice(1);
			if (
				!Number.isSafeInteger(next) ||
				next < 1 ||
				next > 2147483647 ||
				text.length > 4096 ||
				lines.length >= 1000 ||
				/(?:-----BEGIN .*PRIVATE KEY|(?:authorization|token|password|secret|api[_-]?key)\s*[:=]|gh[pousr]_|github_pat_|sk-[a-z0-9_-]{15,})/i.test(
					text,
				)
			)
				return;
			lines.push({ line: next++, text });
			newLeft--;
		} else return;
		if (oldLeft < 0 || newLeft < 0) return;
	}
	if (
		oldLeft ||
		newLeft ||
		deleted !== change.deletions ||
		lines.length !== change.additions
	)
		return;
	return lines;
}

export function repositoryPath(connection: RelayConnection) {
	if (
		!Number.isSafeInteger(connection.installationId) ||
		connection.installationId < 1 ||
		!/^(?!\.)[A-Za-z0-9_.-]+\/(?!\.)[A-Za-z0-9_.-]+$/.test(
			connection.repository,
		)
	)
		throw new Error("Invalid evidence target");
	return `/repos/${connection.repository}`;
}

export async function collectPullEvidence(
	read: EvidenceRead,
	connection: RelayConnection,
	number: number,
	signal: AbortSignal,
) {
	if (!Number.isSafeInteger(number) || number < 1)
		throw new Error("Invalid pull number");
	const root = `${repositoryPath(connection)}/pulls/${number}`;
	const get = async (path: string) => {
		signal.throwIfAborted();
		const value = await read(connection, path, signal);
		signal.throwIfAborted();
		return value;
	};
	const before = pull.parse(await get(root));
	if (
		before.number !== number ||
		before.base.repo?.full_name !== connection.repository
	)
		return;
	const fork = before.head.repo?.full_name !== connection.repository;
	const state = before.merged
		? "merged"
		: before.state === "closed"
			? "closed"
			: before.draft
				? "draft"
				: "open";
	const changes: z.infer<typeof file>[] = [];
	if (state === "open" && !fork && before.changed_files <= 100) {
		for (
			let page = 1;
			page <= 2 && changes.length < before.changed_files;
			page++
		) {
			const files = z
				.array(file)
				.max(50)
				.parse(await get(`${root}/files?per_page=50&page=${page}`));
			changes.push(...files);
			if (files.length < 50) break;
		}
		const after = pull.parse(await get(root));
		if (JSON.stringify(before) !== JSON.stringify(after)) return;
	}
	const files: { path: string; lines: { line: number; text: string }[] }[] = [];
	const paths = new Set<string>();
	let complete =
		state === "open" && !fork && changes.length === before.changed_files;
	let bytes = 0;
	for (const change of changes) {
		if (
			paths.has(change.filename) ||
			(change.status === "renamed" && !change.previous_filename)
		)
			complete = false;
		paths.add(change.filename);
		if (change.previous_filename) paths.add(change.previous_filename);
		const lines = addedLines(change);
		if (
			!lines ||
			change.filename
				.split("/")
				.some((segment) => /^\.env(?:\.|$)|\.(?:pem|key|p12)$/i.test(segment))
		) {
			complete = false;
			continue;
		}
		const item = { path: change.filename, lines };
		bytes += Buffer.byteLength(JSON.stringify(item));
		if (bytes > 128000) complete = false;
		if (complete) files.push(item);
	}
	return {
		installationId: connection.installationId,
		state,
		fork,
		updatedAt: before.updated_at,
		paths: [...paths].sort(),
		review: {
			repository: connection.repository,
			number,
			baseSha: before.base.sha,
			headSha: before.head.sha,
			complete,
			files: complete ? files : [],
		},
	};
}

export function githubEvidenceRead(api: GithubTransport): EvidenceRead {
	return async (connection, path, signal) => {
		const root = repositoryPath(connection);
		if (
			!path.startsWith(root) ||
			!/^\/pulls(?:\?state=open&sort=created&direction=asc&per_page=5&page=\d+|\/\d+(?:\/files\?per_page=50&page=[12])?)$/.test(
				path.slice(root.length),
			)
		)
			throw new Error("Invalid evidence route");
		const value = await readGithubPage(api, connection, path, signal);
		if (path.includes("/pulls?"))
			return z
				.array(z.object({ number: z.int().positive() }))
				.max(5)
				.parse(value);
		if (path.includes("/files?")) return z.array(file).max(50).parse(value);
		return pull.parse(value);
	};
}

export async function readGithubPage(
	api: GithubTransport,
	connection: RelayConnection,
	path: string,
	signal: AbortSignal,
) {
	if (!path.startsWith(`${repositoryPath(connection)}/`))
		throw new Error("Invalid evidence route");
	signal.throwIfAborted();
	const response = await api.request(
		connection.installationId,
		path,
		"GET",
		undefined,
		undefined,
		signal,
	);
	if (!response.ok || response.redirected || !response.body) {
		await response.body?.cancel();
		throw new Error("GitHub evidence unavailable");
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		for (;;) {
			signal.throwIfAborted();
			const part = await reader.read();
			if (part.done) break;
			bytes += part.value.byteLength;
			if (bytes > 2_097_152) throw new Error("GitHub evidence over limit");
			chunks.push(part.value);
		}
		const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		return z.json().parse(value);
	} finally {
		await reader.cancel();
	}
}
