import { clone, create } from "@bufbuild/protobuf";
import type { HttpTransport } from "@hobo/core";
import {
	ArtifactKind,
	ArtifactRefSchema,
	type DiscoveredArtifactRecord,
	DiscoveredArtifactRecordSchema,
	SelectionStrategy,
	SubscriptionKind,
	type SubscriptionRecord,
	SubscriptionRecordSchema,
} from "../../_generated/cd_pb.js";
import type {
	CdContext,
	CredentialResolver,
	Outcome,
	SubscriptionDriver,
} from "../../ports.js";
import {
	bodyBytes,
	credentialHeaders,
	fetchSource,
	redactUrl,
	SOURCE_HTTP_MAX_BYTES,
	upstreamInvalid,
} from "../http.js";
import { field, isRecord, isText, parseJson, sha256Hex } from "../json.js";
import { refuse, SOURCE_REASON } from "../reasons.js";
import { type Candidate, discovered, selectCandidates } from "./common.js";
import {
	DELIM,
	FLUSH,
	fetchPackfile,
	GitFormatError,
	type GitObject,
	type ObjectFormat,
	parseCapabilities,
	parseCommit,
	parseLsRefs,
	pktLine,
	readPack,
	type TreeFile,
	walkTree,
} from "./git-pack.js";
import {
	type GitReleaseDriver,
	materializeGitRelease,
	rejectGit,
} from "./git-release.js";
import { safeHttpsUrl } from "./http-index.js";

export const GIT_AGENT = "hobo-cd/1";
export const GIT_MAX_PACK_BYTES = 64 * 1024 * 1024;
const BRANCH = /^(?!\/|.*\/\/|.*\.\.|.*@\{|.*\.lock$)[A-Za-z0-9._/-]{1,200}$/;

type MutableGitCursor = { hw?: string; at?: string; tree?: string };
export type GitCursor = Readonly<MutableGitCursor>;

function parseGitCursor(cursor: string | undefined): GitCursor {
	const value = cursor ? parseJson(cursor) : undefined;
	if (!isRecord(value)) return {};
	const out: MutableGitCursor = {};
	for (const key of ["hw", "at", "tree"] as const) {
		const item = field(value, key);
		if (isText(item)) out[key] = item;
	}
	return out;
}

function writeGitCursor(cursor: GitCursor): string {
	const out: Record<string, string> = {};
	if (cursor.hw !== undefined) out.hw = cursor.hw;
	if (cursor.at !== undefined) out.at = cursor.at;
	if (cursor.tree !== undefined) out.tree = cursor.tree;
	return JSON.stringify(out);
}

function under(path: string, prefix: string): boolean {
	const clean = prefix.replace(/^\/+|\/+$/g, "");
	return clean === "" || path === clean || path.startsWith(`${clean}/`);
}

export function treeDigest(
	objects: ReadonlyMap<string, GitObject>,
	commit: Readonly<{ tree: string }>,
	subscription: Pick<SubscriptionRecord, "includePaths" | "excludePaths">,
	format: ObjectFormat,
): string {
	if (
		subscription.includePaths.length === 0 &&
		subscription.excludePaths.length === 0
	) {
		return `sha256:${sha256Hex(`hobo.cd.git-tree/v1\nroot ${commit.tree}\n`)}`;
	}
	const lines = walkTree(objects, commit.tree, format)
		.filter(
			(file) =>
				(subscription.includePaths.length === 0 ||
					subscription.includePaths.some((prefix) =>
						under(file.path, prefix),
					)) &&
				!subscription.excludePaths.some((prefix) => under(file.path, prefix)),
		)
		.map((file) => `${file.mode} ${file.oid} ${file.path}\n`)
		.sort();
	return `sha256:${sha256Hex(`hobo.cd.git-paths/v1\n${lines.join("")}`)}`;
}

export function lsRefsRequest(prefix: string, format: ObjectFormat): string {
	return [
		pktLine("command=ls-refs\n"),
		pktLine(`agent=${GIT_AGENT}\n`),
		...(format === "sha256" ? [pktLine("object-format=sha256\n")] : []),
		DELIM,
		pktLine("peel\n"),
		pktLine(`ref-prefix ${prefix}\n`),
		FLUSH,
	].join("");
}

export function fetchRequest(
	wants: readonly string[],
	filter: string,
	format: ObjectFormat,
): string {
	return [
		pktLine("command=fetch\n"),
		pktLine(`agent=${GIT_AGENT}\n`),
		...(format === "sha256" ? [pktLine("object-format=sha256\n")] : []),
		DELIM,
		pktLine("no-progress\n"),
		pktLine("ofs-delta\n"),
		pktLine("deepen 1\n"),
		pktLine(`filter ${filter}\n`),
		...[...new Set(wants)].sort().map((oid) => pktLine(`want ${oid}\n`)),
		pktLine("done\n"),
		FLUSH,
	].join("");
}

type Session = Readonly<{
	base: string;
	headers: Readonly<Record<string, string>>;
	format: ObjectFormat;
	fetchFeatures: ReadonlySet<string>;
}>;

const POST_HEADERS = {
	"git-protocol": "version=2",
	"content-type": "application/x-git-upload-pack-request",
	accept: "application/x-git-upload-pack-result",
} as const;

function gitError(where: string, error: GitFormatError) {
	return upstreamInvalid(where, error.message);
}

export function createGitDriver(
	d: Readonly<{ http: HttpTransport; credentials?: CredentialResolver }>,
): GitReleaseDriver {
	async function open(
		subscription: SubscriptionRecord,
		ctx: CdContext,
	): Promise<Outcome<Session>> {
		const base = subscription.locator.replace(/\/+$/, "");
		const auth = await credentialHeaders(
			d.credentials,
			subscription.credentialRef,
		);
		if (!auth.ok) return auth;
		const response = await fetchSource(
			d.http,
			{
				url: `${base}/info/refs?service=git-upload-pack`,
				headers: { ...auth.value, "git-protocol": "version=2" },
			},
			ctx.now(),
		);
		if (!response.ok) return response;
		const bytes = bodyBytes(response.value, redactUrl(base));
		if (!bytes.ok) return bytes;
		let advert: ReturnType<typeof parseCapabilities>;
		try {
			advert = parseCapabilities(bytes.value);
		} catch (error) {
			return error instanceof GitFormatError
				? gitError(redactUrl(base), error)
				: upstreamInvalid(redactUrl(base), "unreadable advertisement");
		}
		const fetch = advert.capabilities.get("fetch");
		if (
			advert.version !== 2 ||
			!advert.capabilities.has("ls-refs") ||
			fetch === undefined
		) {
			return refuse(
				SOURCE_REASON.gitCapabilityMissing,
				`${redactUrl(base)} does not speak Git protocol v2 (ls-refs and fetch)`,
				"enable protocol v2 on the Git server (protocol.version=2); every major host supports it",
				redactUrl(base),
			);
		}
		const format: ObjectFormat =
			advert.capabilities.get("object-format") === "sha256" ? "sha256" : "sha1";
		return {
			ok: true,
			value: {
				base,
				headers: auth.value,
				format,
				fetchFeatures: new Set(fetch.split(" ")),
			},
		};
	}

	async function post(
		session: Session,
		body: string,
		ctx: CdContext,
		maxResponseBytes?: number,
	): Promise<Outcome<Uint8Array>> {
		const response = await fetchSource(
			d.http,
			{
				method: "POST",
				url: `${session.base}/git-upload-pack`,
				headers: { ...session.headers, ...POST_HEADERS },
				body,
				maxResponseBytes: maxResponseBytes ?? SOURCE_HTTP_MAX_BYTES,
			},
			ctx.now(),
		);
		if (!response.ok) return response;
		return bodyBytes(response.value, redactUrl(session.base));
	}

	async function fetchObjects(
		session: Session,
		wants: readonly string[],
		withTrees: boolean,
		ctx: CdContext,
		blobs = false,
	): Promise<Outcome<ReadonlyMap<string, GitObject>>> {
		const where = redactUrl(session.base);
		if (
			!session.fetchFeatures.has("shallow") ||
			!session.fetchFeatures.has("filter")
		) {
			return refuse(
				SOURCE_REASON.gitCapabilityMissing,
				`${where} does not advertise fetch shallow and filter`,
				"enable uploadpack.allowFilter on the Git server; discovery reads trees only and never clones",
				where,
			);
		}
		const body = await post(
			session,
			fetchRequest(
				wants,
				blobs ? "blob:limit=67108865" : withTrees ? "blob:none" : "tree:0",
				session.format,
			),
			ctx,
			GIT_MAX_PACK_BYTES,
		);
		if (!body.ok) return body;
		if (ctx.signal?.aborted) return rejectGit("SOURCE_CANCELLED");
		if (body.value.byteLength > GIT_MAX_PACK_BYTES)
			return rejectGit("LIMIT_EXCEEDED");
		try {
			return {
				ok: true,
				value: readPack(fetchPackfile(body.value), session.format),
			};
		} catch (error) {
			return error instanceof GitFormatError
				? gitError(where, error)
				: upstreamInvalid(where, "unreadable packfile");
		}
	}

	function artifactFor(
		subscription: SubscriptionRecord,
		oid: string,
		digest: string,
	) {
		return create(ArtifactRefSchema, {
			name: subscription.artifactName || subscription.name,
			kind: subscription.artifactKind || ArtifactKind.SOURCE_TREE,
			digest,
			coordinate: `${redactUrl(subscription.locator)}@${oid}`,
			ecosystem: "git",
		});
	}

	const resolveRelease: GitReleaseDriver["resolveRelease"] = async (
		raw,
		choice,
		deps,
		context,
	) => {
		const signal = context.signal
			? AbortSignal.any([raw.signal, context.signal])
			: raw.signal;
		const ctx = { ...context, signal };
		const subscription = clone(SubscriptionRecordSchema, raw.subscription);
		const artifact = clone(DiscoveredArtifactRecordSchema, raw.artifact);
		const input = { source: raw.source, artifact, subscription, signal };
		const selection = structuredClone(choice);
		const { commit, version } = artifact;
		const tag = !subscription.branch;
		const name = tag ? version : subscription.branch;
		if (
			!ctx.tenant ||
			ctx.tenant !== deps.sources.tenant ||
			ctx.tenant !== deps.assurance.tenant ||
			!ctx.principal.id ||
			subscription.kind !== SubscriptionKind.GIT_REPOSITORY ||
			artifact.source !== input.source ||
			artifact.subscription !== subscription.name ||
			artifact.artifact?.ecosystem !== "git" ||
			!BRANCH.test(name) ||
			!safeHttpsUrl(subscription.locator) ||
			redactUrl(subscription.locator) !== subscription.locator ||
			!/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(commit) ||
			artifact.artifact.coordinate !== `${subscription.locator}@${commit}` ||
			!deps.sources.allowsOrigin(new URL(subscription.locator).origin, input)
		)
			return rejectGit("SOURCE_DENIED");
		const ref = tag ? `refs/tags/${name}` : `refs/heads/${name}`;
		const authorize = async () => {
			signal.throwIfAborted();
			const allowed = await deps.sources.authorize(input, ctx);
			signal.throwIfAborted();
			return allowed;
		};
		async function cancellable<T>(
			action: () => Promise<Outcome<T>>,
		): Promise<Outcome<T>> {
			signal.throwIfAborted();
			let stop = () => {};
			const cancelled = new Promise<Outcome<T>>((resolve) => {
				stop = () => resolve(rejectGit("SOURCE_CANCELLED"));
				signal.addEventListener("abort", stop, { once: true });
			});
			try {
				return await Promise.race([action(), cancelled]);
			} finally {
				signal.removeEventListener("abort", stop);
			}
		}
		try {
			if (!(await authorize())) return rejectGit("SOURCE_DENIED");
			const session = await cancellable(() => open(subscription, ctx));
			if (!session.ok) return rejectGit("SOURCE_DENIED");
			const remote = session.value;
			const readRef = async () => {
				const listed = await cancellable(() =>
					post(remote, lsRefsRequest(ref, remote.format), ctx),
				);
				signal.throwIfAborted();
				if (!listed.ok) return;
				const same = parseLsRefs(listed.value).filter(
					(row) => row.name === ref,
				);
				const first = same[0];
				if (
					!first ||
					same.length !== 1 ||
					(first.peeled ?? first.oid) !== commit ||
					first.oid.length !== (remote.format === "sha1" ? 40 : 64)
				)
					return;
				return first.oid;
			};
			const original = await readRef();
			if (!original) return rejectGit("STALE_PLAN");
			const objects = await cancellable(() =>
				fetchObjects(remote, [commit], true, ctx),
			);
			signal.throwIfAborted();
			if (!objects.ok) return rejectGit("INTEGRITY_MISMATCH");
			const object = objects.value.get(commit);
			if (object?.type !== "commit") return rejectGit("INTEGRITY_MISMATCH");
			const root = parseCommit(object.data);
			if (
				treeDigest(objects.value, root, subscription, remote.format) !==
				artifact.artifact.digest
			)
				return rejectGit("STALE_PLAN");
			const files = walkTree(objects.value, root.tree, remote.format).filter(
				(item) =>
					(!subscription.includePaths.length ||
						subscription.includePaths.some((prefix) =>
							under(item.path, prefix),
						)) &&
					!subscription.excludePaths.some((prefix) => under(item.path, prefix)),
			);
			let remaining = 256 * 1024 * 1024;
			let fileCount = 0;
			async function blobs(
				entries: readonly TreeFile[],
			): Promise<Outcome<ReadonlyMap<string, Uint8Array>>> {
				const output = new Map<string, Uint8Array>();
				fileCount += entries.length;
				if (fileCount > 1024) return rejectGit("LIMIT_EXCEEDED");
				for (let index = 0; index < entries.length; index += 64) {
					if (!(await authorize())) return rejectGit("SOURCE_DENIED");
					const page = entries.slice(index, index + 64);
					const fetched = await cancellable(() =>
						fetchObjects(
							remote,
							page.map((entry) => entry.oid),
							false,
							ctx,
							true,
						),
					);
					signal.throwIfAborted();
					if (!fetched.ok) return rejectGit("INTEGRITY_MISMATCH");
					for (const entry of page) {
						const blob = fetched.value.get(entry.oid);
						if (blob?.type !== "blob") return rejectGit("INTEGRITY_MISMATCH");
						remaining -= blob.data.byteLength;
						if (remaining < 0) return rejectGit("LIMIT_EXCEEDED");
						if (
							new TextDecoder()
								.decode(blob.data.subarray(0, 64))
								.startsWith("version https://git-lfs.github.com/spec/")
						)
							return rejectGit("SOURCE_UNSUPPORTED");
						output.set(entry.path, blob.data);
					}
				}
				return { ok: true, value: output };
			}
			const result = await materializeGitRelease(
				input,
				selection,
				deps,
				ctx,
				ref,
				root.tree,
				files,
				blobs,
			);
			signal.throwIfAborted();
			if (!result.ok) return result;
			if (!(await authorize())) return rejectGit("SOURCE_DENIED");
			if ((await readRef()) !== original) return rejectGit("STALE_PLAN");
			return result;
		} catch {
			return rejectGit(
				signal.aborted ? "SOURCE_CANCELLED" : "INTEGRITY_MISMATCH",
			);
		}
	};
	return {
		resolveRelease,
		kind: SubscriptionKind.GIT_REPOSITORY,
		async discover(input, ctx) {
			const { subscription } = input;
			if (!safeHttpsUrl(subscription.locator)) {
				return refuse(
					SOURCE_REASON.invalid,
					"Git locator must be an https URL without credentials",
					"use https://host/owner/repo.git and a credentialRef",
					"locator",
				);
			}
			if (subscription.branch !== "" && !BRANCH.test(subscription.branch)) {
				return refuse(
					SOURCE_REASON.invalid,
					`branch ${JSON.stringify(subscription.branch)} is not a valid ref name`,
					"name a branch such as main or release/1.x",
					"branch",
				);
			}
			const session = await open(subscription, ctx);
			if (!session.ok) return session;
			const where = redactUrl(session.value.base);
			const prefix =
				subscription.branch !== ""
					? `refs/heads/${subscription.branch}`
					: "refs/tags/";
			const listed = await post(
				session.value,
				lsRefsRequest(prefix, session.value.format),
				ctx,
			);
			if (!listed.ok) return listed;
			let refs: ReturnType<typeof parseLsRefs>;
			try {
				refs = parseLsRefs(listed.value);
			} catch (error) {
				return error instanceof GitFormatError
					? gitError(where, error)
					: upstreamInvalid(where, "unreadable ls-refs");
			}
			const withTrees =
				subscription.includePaths.length > 0 ||
				subscription.excludePaths.length > 0;
			const previous = parseGitCursor(input.cursor);
			if (subscription.branch !== "")
				return discoverBranch(
					input,
					ctx,
					session.value,
					refs,
					previous,
					withTrees,
				);
			const tags = refs
				.filter((ref) => ref.name.startsWith("refs/tags/"))
				.map((ref) => ({
					version: ref.name.slice("refs/tags/".length),
					oid: ref.peeled ?? ref.oid,
				}));
			const commitOf = new Map(tags.map((tag) => [tag.version, tag.oid]));
			const picked = selectCandidates(
				subscription,
				tags.map((tag) => ({
					version: tag.version,
					rank: tag.version,
					artifact: create(ArtifactRefSchema, {}),
				})),
				previous.hw === undefined
					? undefined
					: writeGitCursor({ hw: previous.hw }),
			);
			if (picked.selected.length === 0)
				return {
					ok: true,
					value: { artifacts: [], cursor: writeGitCursor(previous) },
				};
			const wants = picked.selected.flatMap((item) => {
				const oid = commitOf.get(item.version);
				return oid ? [oid] : [];
			});
			const objects = await fetchObjects(session.value, wants, withTrees, ctx);
			if (!objects.ok) return objects;
			const artifacts: DiscoveredArtifactRecord[] = [];
			for (const item of picked.selected) {
				const oid = commitOf.get(item.version) ?? "";
				const object = objects.value.get(oid);
				if (object?.type !== "commit")
					return upstreamInvalid(
						where,
						`tag ${item.version} does not point at a fetched commit`,
					);
				try {
					const commit = parseCommit(object.data);
					const digest = treeDigest(
						objects.value,
						commit,
						subscription,
						session.value.format,
					);
					const candidate: Candidate = {
						...item,
						artifact: artifactFor(subscription, oid, digest),
						commit: oid,
					};
					artifacts.push(discovered(input, candidate, ctx));
				} catch (error) {
					return error instanceof GitFormatError
						? gitError(where, error)
						: upstreamInvalid(where, "unreadable commit");
				}
			}
			const last = picked.selected.at(-1);
			return {
				ok: true,
				value: {
					artifacts,
					cursor: writeGitCursor(
						last ? { ...previous, hw: last.rank } : previous,
					),
				},
			};
		},
	};

	async function discoverBranch(
		input: Parameters<SubscriptionDriver["discover"]>[0],
		ctx: CdContext,
		session: Session,
		refs: ReturnType<typeof parseLsRefs>,
		previous: GitCursor,
		withTrees: boolean,
	): Promise<
		Outcome<
			Readonly<{
				artifacts: readonly DiscoveredArtifactRecord[];
				cursor: string;
			}>
		>
	> {
		const { subscription } = input;
		const where = redactUrl(session.base);
		const head = refs.find(
			(ref) => ref.name === `refs/heads/${subscription.branch}`,
		);
		if (!head) {
			return refuse(
				SOURCE_REASON.notFound,
				`${where} has no branch ${subscription.branch}`,
				"fix the subscription branch",
				subscription.branch,
			);
		}
		if (head.oid === previous.at)
			return {
				ok: true,
				value: { artifacts: [], cursor: writeGitCursor(previous) },
			};
		const objects = await fetchObjects(session, [head.oid], withTrees, ctx);
		if (!objects.ok) return objects;
		const object = objects.value.get(head.oid);
		if (object?.type !== "commit")
			return upstreamInvalid(where, `branch head ${head.oid} was not fetched`);
		try {
			const commit = parseCommit(object.data);
			const rank = `${String(commit.committedAtMs).padStart(15, "0")}\u0000${head.oid}`;
			if (previous.hw !== undefined && rank <= previous.hw) {
				return {
					ok: true,
					value: {
						artifacts: [],
						cursor: writeGitCursor({ ...previous, at: head.oid }),
					},
				};
			}
			const digest = treeDigest(
				objects.value,
				commit,
				subscription,
				session.format,
			);
			const cursor = writeGitCursor({ hw: rank, at: head.oid, tree: digest });
			if (digest === previous.tree)
				return { ok: true, value: { artifacts: [], cursor } };
			const candidate: Candidate = {
				version: head.oid,
				rank,
				artifact: artifactFor(subscription, head.oid, digest),
				commit: head.oid,
			};
			return {
				ok: true,
				value: { artifacts: [discovered(input, candidate, ctx)], cursor },
			};
		} catch (error) {
			return error instanceof GitFormatError
				? gitError(where, error)
				: upstreamInvalid(where, "unreadable commit");
		}
	}
}

export function gitSelectionAllowed(
	subscription: Pick<SubscriptionRecord, "branch" | "selection">,
): boolean {
	if (subscription.branch !== "") {
		return (
			subscription.selection === SelectionStrategy.NEWEST_COMMIT ||
			subscription.selection === SelectionStrategy.UNSPECIFIED
		);
	}
	return (
		subscription.selection !== SelectionStrategy.NEWEST_BUILD &&
		subscription.selection !== SelectionStrategy.NEWEST_COMMIT
	);
}
