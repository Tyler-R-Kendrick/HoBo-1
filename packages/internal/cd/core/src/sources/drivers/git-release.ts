import { create } from "@bufbuild/protobuf";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import {
	type ArtifactRef,
	ReasonRecordSchema,
	type ReleaseRecord,
	SubscriptionKind,
} from "../../_generated/cd_pb.js";
import { checkEntry } from "../../_generated/cue/release/parse.js";
import { checkSourceLocator } from "../../_generated/cue/unnamed/parse.js";
import { parseRelease, releaseId } from "../../freight/release.js";
import {
	type NormalizedApplicationRelease,
	normalizeApplicationRelease,
} from "../../ingest/release-normalization.js";
import type {
	CdContext,
	Digest,
	Outcome,
	Refusal,
	SubscriptionDriver,
} from "../../ports.js";
import {
	type SourceAssurance,
	type SourceAssuranceDeps,
	verifySourceAssurance,
} from "../../provenance/assurance.js";
import {
	canonical,
	isDigest,
	isRecord,
	isText,
	sha256Digest,
} from "../json.js";
import {
	resolveSourceArtifact,
	type SourceResolutionBindings,
	type SourceResolutionInput,
	type SourceResolutionResult,
} from "../resolution.js";
import type { TreeFile } from "./git-pack.js";
import { safeHttpsUrl } from "./http-index.js";
import { parseOciLocator } from "./oci.js";

export type GitReleaseSelection =
	| Readonly<{ kind: "directory"; path: string; release: ReleaseRecord }>
	| Readonly<{ kind: "declaration"; path: string }>;
export type GitReleaseBindings = Readonly<{
	sources: SourceResolutionBindings;
	assurance: SourceAssuranceDeps;
	external?: (
		coordinate: string,
		digest: Digest,
		ctx: CdContext,
		memberKey: string,
	) => Promise<
		| Readonly<{ driver: SubscriptionDriver; input: SourceResolutionInput }>
		| undefined
	>;
	proof?: (
		artifact: ArtifactRef,
		ctx: CdContext,
	) => Promise<
		Readonly<{ statement: Uint8Array; bundle?: Uint8Array }> | undefined
	>;
}>;
export type ResolvedGitRelease = Readonly<{
	release: ReleaseRecord;
	releaseId: ReturnType<typeof releaseId>;
	commit: string;
	tree: string;
	ref: string;
	paths: readonly string[];
	directories: ReadonlyMap<string, NormalizedApplicationRelease>;
	external: ReadonlyMap<string, SourceResolutionResult>;
	assurance: readonly SourceAssurance[];
}>;
export interface GitReleaseDriver extends SubscriptionDriver {
	resolveRelease(
		input: SourceResolutionInput,
		selection: GitReleaseSelection,
		deps: GitReleaseBindings,
		ctx: CdContext,
	): Promise<Outcome<ResolvedGitRelease>>;
}

const remediation = {
	BUILD_REQUIRED:
		"Publish a completed directory with its entry file or select a JSON release declaration.",
	SOURCE_UNSUPPORTED:
		"Select regular output files without symlinks, submodules, LFS pointers or executable declarations.",
	SOURCE_DENIED:
		"Use an authorized repository, source and artifact store in the same tenant.",
	SOURCE_CANCELLED: "Retry the original selection when ready.",
	STALE_PLAN:
		"Review the changed Git ref or selected paths before resolving again.",
	LIMIT_EXCEEDED: "Select a smaller, bounded set of finished files.",
	INTEGRITY_MISMATCH:
		"Verify the complete Git commit, selected blobs, and release content digests.",
};

export function rejectGit(code: keyof typeof remediation): Refusal {
	return {
		ok: false,
		reasons: [
			create(ReasonRecordSchema, {
				code,
				message: code,
				remediation: remediation[code],
				subject: "git",
			}),
		],
	};
}

type BlobReader = (
	entries: readonly TreeFile[],
) => Promise<Outcome<ReadonlyMap<string, Uint8Array>>>;

function location(value: string, digest: Digest) {
	if (!checkSourceLocator(value).ok) return;
	if (safeHttpsUrl(value)) {
		const url = new URL(value);
		if (url.search || url.hash || url.href !== value) return;
		return { kind: SubscriptionKind.HTTP_INDEX, coordinate: value };
	}
	const coordinate = value.replace(/^oci:\/\//, "");
	const suffix = `@${digest}`;
	if (
		coordinate.endsWith(suffix) &&
		parseOciLocator(coordinate.slice(0, -suffix.length)).ok
	)
		return { kind: SubscriptionKind.OCI_REPOSITORY, coordinate };
	return;
}

async function declaration(
	selection: GitReleaseSelection,
	files: readonly TreeFile[],
	read: BlobReader,
) {
	if (selection.kind === "directory") {
		const release = parseRelease(selection.release);
		if (!release.ok) return release;
		const first = release.value.members[0];
		if (!first || release.value.members.length !== 1)
			return rejectGit("SOURCE_UNSUPPORTED");
		return {
			ok: true,
			value: {
				release: release.value,
				locations: new Map([[first.key, selection.path]]),
			},
		} as const;
	}
	const file = files.find((item) => item.path === selection.path);
	if (!file) return rejectGit("BUILD_REQUIRED");
	if (
		file.mode !== "100644" ||
		!selection.path.endsWith(".json") ||
		!checkEntry(selection.path).ok
	)
		return rejectGit("SOURCE_UNSUPPORTED");
	const bytes = await read([file]);
	if (!bytes.ok) return bytes;
	const document = bytes.value.get(selection.path);
	if (!document || document.byteLength > 262144)
		return rejectGit("LIMIT_EXCEEDED");
	const data = parseBudgetPolicyDocumentJson(
		new TextDecoder("utf8", { fatal: true }).decode(document),
	);
	if (
		!isRecord(data) ||
		!isRecord(data.locations) ||
		!isRecord(data.release) ||
		Object.keys(data).length !== 2
	)
		return rejectGit("SOURCE_UNSUPPORTED");
	const result = parseRelease(JSON.stringify(data.release));
	if (!result.ok) return result;
	const locations = new Map<string, string>();
	for (const [key, value] of Object.entries(data.locations)) {
		if (
			!isText(value) ||
			!value ||
			!result.value.members.some((member) => member.key === key)
		)
			return rejectGit("SOURCE_UNSUPPORTED");
		locations.set(key, value);
	}
	if (result.value.members.length !== locations.size)
		return rejectGit("SOURCE_UNSUPPORTED");
	return { ok: true, value: { release: result.value, locations } } as const;
}

export async function materializeGitRelease(
	input: SourceResolutionInput,
	selection: GitReleaseSelection,
	deps: GitReleaseBindings,
	ctx: CdContext,
	ref: string,
	tree: string,
	files: readonly TreeFile[],
	read: BlobReader,
): Promise<Outcome<ResolvedGitRelease>> {
	const loaded = await declaration(selection, files, read);
	if (!loaded.ok) return loaded;
	const { release, locations } = loaded.value;
	const { commit } = input.artifact;
	const directories = new Map<string, NormalizedApplicationRelease>();
	const external = new Map<string, SourceResolutionResult>();
	const assurance: SourceAssurance[] = [];
	const paths = new Set<string>(
		selection.kind === "declaration" ? [selection.path] : [],
	);
	async function verify(artifact: ArtifactRef, origin: Digest) {
		const proof = await deps.proof?.(artifact, ctx);
		const evidence = await verifySourceAssurance(
			{ ...deps.assurance, artifacts: deps.sources.artifacts },
			{ artifact, origin, ...proof },
			ctx,
		);
		if (!evidence.ok) return evidence;
		assurance.push(evidence.value);
		return undefined;
	}
	for (const member of release.members) {
		input.signal.throwIfAborted();
		const target = locations.get(member.key);
		if (
			!target ||
			member.subject.case !== "content" ||
			!isDigest(member.subject.value)
		)
			return rejectGit("SOURCE_UNSUPPORTED");
		const digest = member.subject.value;
		const origin = sha256Digest(
			canonical([
				ctx.tenant,
				input.subscription.locator,
				ref,
				commit,
				tree,
				target,
				member.key,
			]),
		);
		if (target !== "." && !checkEntry(target).ok) {
			const address = location(target, digest);
			if (!address || selection.kind !== "declaration")
				return rejectGit("SOURCE_UNSUPPORTED");
			const bound = await deps.external?.(
				address.coordinate,
				digest,
				ctx,
				member.key,
			);
			if (
				!bound ||
				bound.driver.kind !== address.kind ||
				bound.input.artifact.artifact?.coordinate !== address.coordinate ||
				bound.input.artifact.artifact.digest !== digest
			)
				return rejectGit("SOURCE_DENIED");
			const acquired = await resolveSourceArtifact(
				bound.driver,
				{
					...bound.input,
					signal: AbortSignal.any([bound.input.signal, input.signal]),
				},
				ctx,
				deps.sources,
			);
			if (!acquired.ok) return acquired;
			if (acquired.value.artifact.digest !== digest)
				return rejectGit("INTEGRITY_MISMATCH");
			const denied = await verify(
				acquired.value.artifact,
				sha256Digest(canonical([origin, acquired.value.origin])),
			);
			if (denied) return denied;
			external.set(member.key, acquired.value);
			continue;
		}
		const prefix = target === "." ? "" : `${target}/`;
		const entries = files.filter((item) => item.path.startsWith(prefix));
		if (
			!entries.length ||
			!entries.some((item) => item.path === prefix + member.entry)
		)
			return rejectGit("BUILD_REQUIRED");
		if (entries.length > 254) return rejectGit("LIMIT_EXCEEDED");
		if (
			entries.some(
				(item) =>
					!["100644", "100755"].includes(item.mode) ||
					!checkEntry(item.path.slice(prefix.length)).ok,
			)
		)
			return rejectGit("SOURCE_UNSUPPORTED");
		const payload = await read(entries);
		if (!payload.ok) return payload;
		const retained = new Map<string, Uint8Array>();
		for (const [path, bytes] of payload.value) {
			paths.add(path);
			retained.set(path.slice(prefix.length), bytes);
		}
		const normalized = await normalizeApplicationRelease(
			{
				release,
				memberKey: member.key,
				payload: { kind: "directory", files: retained },
			},
			deps.sources,
			ctx,
		);
		if (!normalized.ok) return normalized;
		for (const artifact of normalized.value.manifest.artifacts) {
			if (!artifact.name.startsWith("files/")) continue;
			const denied = await verify(artifact, origin);
			if (denied) return denied;
		}
		directories.set(member.key, normalized.value);
	}
	return {
		ok: true,
		value: {
			release,
			releaseId: releaseId(release),
			commit,
			tree,
			ref,
			paths: [...paths].sort(),
			directories,
			external,
			assurance,
		},
	};
}
