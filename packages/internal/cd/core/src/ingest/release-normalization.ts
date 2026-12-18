import { create } from "@bufbuild/protobuf";
import {
	ArtifactKind,
	type ArtifactRef,
	type FreightManifestRecord,
	FreightManifestRecordSchema,
	type ReleaseMemberRecord,
	type ReleaseRecord,
} from "../_generated/cd_pb.js";
import {
	checkEntry,
	type ParsedReleaseId,
} from "../_generated/cue/release/parse.js";
import { parseDigest, sha256Digest } from "../artifacts/digest.js";
import { FREIGHT_MANIFEST_SCHEMA } from "../events.js";
import { canonicalJson } from "../freight/canonical.js";
import { freightIdentity, parseFreightManifest } from "../freight/manifest.js";
import { FREIGHT_REASON, refuse } from "../freight/reasons.js";
import { parseRelease, releaseId } from "../freight/release.js";
import type {
	ArtifactStore,
	CdContext,
	Digest,
	FreightId,
	Outcome,
} from "../ports.js";

const encoder = new TextEncoder();
const applicationSchema = "hobo.application/v1";
const declaration = encoder.encode(
	canonicalJson({
		schema: "hobo.manifest/v1",
		componentHost: { kind: "application", version: "1" },
		resources: {
			application: { type: "data.v1", port: `hobo:${applicationSchema}` },
		},
	}),
);
export const APPLICATION_DECLARATION_HASH = sha256Digest(declaration);
const maxTotalBytes = 256 * 1024 * 1024;
const maxFileBytes = 64 * 1024 * 1024;
type Files = ReadonlyMap<string, Uint8Array>;
type Payload =
	| Readonly<{ kind: "raw" | "archive"; bytes: Uint8Array }>
	| Readonly<{ kind: "directory"; files: Files }>;
export type ApplicationReleaseInput = Readonly<{
	release: ReleaseRecord;
	memberKey: string;
	declarationHash?: string;
	payload: Payload;
}>;
export type ApplicationReleaseDeps = Readonly<{
	tenant: string;
	artifacts: Pick<ArtifactStore, "put" | "get">;
	readArchive?: (
		bytes: Uint8Array,
		digest: Digest,
		signal?: AbortSignal,
	) => Promise<Outcome<Files>>;
}>;
export type NormalizedApplicationRelease = Readonly<{
	manifest: FreightManifestRecord;
	freightId: FreightId;
	releaseId: ParsedReleaseId;
	treeDigest: Digest;
	archiveDigest?: Digest;
}>;

function invalid(message: string) {
	return refuse(
		FREIGHT_REASON.releaseInvalid,
		message,
		"select the matching verified application output and declaration",
		"application",
	);
}

export function canonicalFileIndex(
	files: readonly Readonly<{ path: string; size: number; sha256: string }>[],
): Uint8Array {
	const index = [...files].sort(({ path: a }, { path: b }) =>
		a < b ? -1 : a > b ? 1 : 0,
	);
	return encoder.encode(`hobo.file-index.v1\n${canonicalJson(index)}`);
}

export function fileIndexDigest(files: Files): Digest {
	const index = [...files].map(([path, bytes]) => ({
		path,
		size: bytes.byteLength,
		sha256: sha256Digest(bytes),
	}));
	return sha256Digest(canonicalFileIndex(index));
}

function compatible(member: ReleaseMemberRecord, count: number) {
	const { type, os, entry } = member;
	if (!entry) return false;
	if (
		["ios", "android", "desktop", "lambda", "oci", "worker"].includes(type) &&
		count !== 1
	)
		return false;
	switch (type) {
		case "static":
			return entry === "index.html";
		case "ios":
			return os === "ios" && entry.endsWith(".ipa");
		case "android":
			return os === "android" && entry.endsWith(".aab");
		case "desktop":
		case "native":
			return ["win32", "darwin", "linux"].includes(os);
		case "lambda":
			return entry.endsWith(".zip");
		default:
			return true;
	}
}

function snapshot(files: Files, member: ReleaseMemberRecord): Outcome<Files> {
	if (
		files.size < 1 ||
		files.size > 254 ||
		!member.entry ||
		!files.get(member.entry)?.byteLength ||
		!compatible(member, files.size)
	)
		return invalid(
			"missing or incompatible application entry, platform or file set",
		);
	const paths = new Set([...files.keys()].map((path) => path.toLowerCase()));
	if (paths.size !== files.size) return invalid("duplicate application paths");
	const result = new Map<string, Uint8Array>();
	let remaining = maxTotalBytes;
	for (const [path, data] of files) {
		if (
			path.length > 230 ||
			!checkEntry(path).ok ||
			path
				.toLowerCase()
				.split("/")
				.some(
					(_, index, parts) =>
						index > 0 && paths.has(parts.slice(0, index).join("/")),
				)
		)
			return invalid("unsafe or overlapping application paths");
		if (data.byteLength > maxFileBytes || data.byteLength > remaining)
			return invalid(
				"application exceeds the 64 MiB file or 256 MiB bundle limit",
			);
		remaining -= data.byteLength;
		result.set(path, Uint8Array.from(data));
	}
	return { ok: true, value: result };
}

async function members(
	payload: Payload,
	member: ReleaseMemberRecord,
	deps: Pick<ApplicationReleaseDeps, "readArchive">,
	ctx: CdContext,
): Promise<Outcome<Files>> {
	if (!member.entry) return invalid("an application file entry is required");
	if (payload.kind === "directory") return snapshot(payload.files, member);
	if (!payload.bytes.byteLength || payload.bytes.byteLength > maxTotalBytes)
		return invalid("empty or oversized application payload");
	const digest = sha256Digest(payload.bytes);
	if (digest !== member.subject.value)
		return invalid(
			"original application bytes differ from the selected digest",
		);
	if (payload.kind === "raw")
		return snapshot(new Map([[member.entry, payload.bytes]]), member);
	if (
		!deps.readArchive ||
		!["static", "service", "worker"].includes(member.type)
	)
		return invalid(
			"an approved reader is required for an extractable distribution",
		);
	const unpacked = await deps.readArchive(
		Uint8Array.from(payload.bytes),
		digest,
		ctx.signal,
	);
	return unpacked.ok ? snapshot(unpacked.value, member) : unpacked;
}

function applicationIndex(
	release: ReleaseRecord,
	member: ReleaseMemberRecord,
	paths: string[],
) {
	return encoder.encode(
		JSON.stringify({
			schemaVersion: applicationSchema,
			bindle: release.app,
			version: member.version ?? release.version,
			kind: member.type,
			platform: member.os,
			arch: member.arch,
			entry: member.entry,
			files: paths,
		}),
	);
}
type VerificationDeps = Readonly<{
	artifacts: Pick<ArtifactStore, "get">;
	readArchive?: ApplicationReleaseDeps["readArchive"];
}>;

async function storedApplication(
	manifest: FreightManifestRecord,
	deps: VerificationDeps,
	ctx: CdContext,
): Promise<Files | undefined> {
	const files = new Map<string, Uint8Array>();
	let remaining = maxTotalBytes;
	if (manifest.artifacts.length > 256) return;
	for (const ref of manifest.artifacts) {
		ctx.signal?.throwIfAborted();
		const file = ref.name.startsWith("files/");
		if (
			!file &&
			ref.name !== "application.declaration" &&
			ref.name !== "application.index"
		)
			return;
		const limit = file ? Math.min(maxFileBytes, remaining) : 65536;
		const digest = parseDigest(ref.digest);
		if (!digest || ref.sizeBytes < 0n || ref.sizeBytes > BigInt(limit)) return;
		const bytes = await deps.artifacts.get(digest);
		if (
			!bytes ||
			BigInt(bytes.byteLength) !== ref.sizeBytes ||
			sha256Digest(bytes) !== digest
		)
			return;
		if (file) {
			remaining -= bytes.byteLength;
			files.set(ref.name.slice(6), bytes);
		}
	}
	return files.size + 2 === manifest.artifacts.length ? files : undefined;
}

export async function verifyApplicationContent(
	release: ReleaseRecord,
	key: string,
	manifest: FreightManifestRecord,
	ctx: CdContext,
	deps: VerificationDeps,
): Promise<boolean> {
	try {
		const member = release.members.find((m) => m.key === key);
		if (
			member?.subject.case !== "content" ||
			!member.entry ||
			manifest.declarationHash !== APPLICATION_DECLARATION_HASH ||
			manifest.bindle !== release.app ||
			!manifest.artifacts.some(
				(a) =>
					a.name === "application.declaration" &&
					a.digest === APPLICATION_DECLARATION_HASH,
			)
		)
			return false;
		const files = await storedApplication(manifest, deps, ctx);
		if (!files || !snapshot(files, member).ok) return false;
		const index = applicationIndex(release, member, [...files.keys()].sort());
		if (
			index.byteLength > 65536 ||
			!manifest.artifacts.some(
				(a) =>
					a.name === "application.index" && a.digest === sha256Digest(index),
			)
		)
			return false;
		const digest = parseDigest(member.subject.value);
		if (!digest) return false;
		const entry = files.get(member.entry);
		if (files.size === 1 && entry && sha256Digest(entry) === digest)
			return true;
		const tree = fileIndexDigest(files);
		if (tree === digest) return true;
		if (!deps.readArchive) return false;
		const bytes = await deps.artifacts.get(digest);
		if (!bytes) return false;
		const unpacked = await members(
			{ kind: "archive", bytes },
			member,
			{ readArchive: deps.readArchive },
			ctx,
		);
		return unpacked.ok && fileIndexDigest(unpacked.value) === tree;
	} catch {
		return false;
	}
}

async function retained(
	deps: ApplicationReleaseDeps,
	ctx: CdContext,
	name: string,
	bytes: Uint8Array,
	kind: ArtifactKind,
	mediaType: string,
): Promise<ArtifactRef> {
	ctx.signal?.throwIfAborted();
	const digest = sha256Digest(bytes);
	const ref = await deps.artifacts.put(bytes, { name, kind, mediaType }, ctx);
	if (
		ref.name !== name ||
		ref.kind !== kind ||
		ref.mediaType !== mediaType ||
		ref.ecosystem !== "store" ||
		ref.digest !== digest ||
		ref.sizeBytes !== BigInt(bytes.byteLength)
	)
		throw new Error("inconsistent artifact receipt");
	const copy = await deps.artifacts.get(digest);
	if (!copy || sha256Digest(copy) !== digest)
		throw new Error("unverified application bytes");
	return ref;
}

export async function normalizeApplicationRelease(
	input: ApplicationReleaseInput,
	deps: ApplicationReleaseDeps,
	ctx: CdContext,
): Promise<Outcome<NormalizedApplicationRelease>> {
	if (!ctx.tenant || ctx.tenant !== deps.tenant)
		return refuse(
			FREIGHT_REASON.unauthorized,
			"application tenant mismatch",
			"select the authenticated tenant's artifact store",
		);
	const parsed = parseRelease(input.release);
	if (!parsed.ok) return parsed;
	const release = parsed.value;
	const member = release.members.find((item) => item.key === input.memberKey);
	if (member?.subject.case !== "content")
		return invalid("a pinned application member is required");
	if (
		release.app.length > 96 ||
		(member.version ?? release.version).length > 80 ||
		release.app.includes("+")
	)
		return invalid("unsupported application name or version");
	if (
		input.declarationHash !== undefined &&
		input.declarationHash !== APPLICATION_DECLARATION_HASH
	)
		return invalid("application declaration mismatch");
	try {
		ctx.signal?.throwIfAborted();
		const { payload } = input;
		const prepared = await members(payload, member, deps, ctx);
		if (!prepared.ok) return prepared;
		const files = prepared.value;
		const treeDigest = fileIndexDigest(files);
		if (payload.kind === "directory" && member.subject.value !== treeDigest)
			return invalid("application file index differs from the selected digest");
		const paths = [...files.keys()].sort();
		const index = applicationIndex(release, member, paths);
		if (index.byteLength > 65536)
			return invalid("application index exceeds 64 KiB");
		let archiveDigest: Digest | undefined;
		if (payload.kind === "archive") {
			archiveDigest = sha256Digest(payload.bytes);
			if (archiveDigest !== member.subject.value)
				return invalid("archive changed during inspection");
			await retained(
				deps,
				ctx,
				"application.archive",
				Uint8Array.from(payload.bytes),
				ArtifactKind.PACKAGE,
				"application/octet-stream",
			);
		}
		const refs = [
			await retained(
				deps,
				ctx,
				"application.declaration",
				declaration.slice(),
				ArtifactKind.SOURCE_TREE,
				"application/json",
			),
			await retained(
				deps,
				ctx,
				"application.index",
				index,
				ArtifactKind.PACKAGE,
				"application/json",
			),
		];
		for (const path of paths) {
			const bytes = files.get(path);
			if (!bytes) return invalid("application member disappeared");
			refs.push(
				await retained(
					deps,
					ctx,
					`files/${path}`,
					bytes,
					ArtifactKind.PACKAGE,
					"application/octet-stream",
				),
			);
		}
		ctx.signal?.throwIfAborted();
		const checked = parseFreightManifest(
			create(FreightManifestRecordSchema, {
				schemaVersion: FREIGHT_MANIFEST_SCHEMA,
				bindle: release.app,
				declarationHash: APPLICATION_DECLARATION_HASH,
				artifacts: refs,
			}),
		);
		if (!checked.ok) return checked;
		const value = {
			manifest: checked.value,
			freightId: freightIdentity(checked.value).freightId,
			releaseId: releaseId(release),
			treeDigest,
		};
		return {
			ok: true,
			value: archiveDigest ? { ...value, archiveDigest } : value,
		};
	} catch {
		return refuse(
			FREIGHT_REASON.artifactsUnverified,
			"application bytes could not be verified or retained",
			"check the selected content and tenant store before retrying",
		);
	}
}
