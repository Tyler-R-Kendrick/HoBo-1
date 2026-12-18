import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	ArtifactKind,
	type ArtifactStore,
	type CdContext,
	type ContinuousDelivery,
	type FreightManifestRecord,
	FreightManifestRecordSchema,
} from "@hobo/cd-core";
import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import { MIGRATION_LABEL } from "@hobo/cd-core/promotion";
import {
	APPLICATION_PORT,
	type ApplicationBundle,
	retainedFiles,
	validateApplication,
} from "@hobo-labs/platform-sdk/providers/prebuilt/application";
import {
	canonicalManifestHash,
	parseManifest,
	serializeManifest,
} from "@hobo-labs/sdk";
import { type JsonValue, parseJsonValue } from "./json.js";

export {
	APPLICATION_PORT,
	type ApplicationBundle,
	type ApplicationSpec,
	applicationFileName,
	applicationKind,
	validateApplication,
} from "@hobo-labs/platform-sdk/providers/prebuilt/application";

export const APPLICATION_PROVIDER = "hobo-application";
const declaration = parseManifest({
	schema: "hobo.manifest/v1",
	componentHost: { kind: "application", version: "1" },
	resources: {
		application: { type: "data.v1", port: `hobo:${APPLICATION_PORT}` },
	},
});
const canonical = Buffer.from(serializeManifest(declaration));
const declarationHash = canonicalManifestHash(declaration);
const maxBytes = 256 * 1024 * 1024;
async function readMember(root: string, name: string, remaining: number) {
	let path = root;
	for (const part of name.split("/")) {
		path = join(path, part);
		const info = await lstat(path);
		if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile()))
			throw new Error("Only regular application files are allowed.");
	}
	if ((await realpath(path)) !== path)
		throw new Error(
			"Application files must stay under the manifest directory.",
		);
	const handle = await open(
		path,
		constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
	);
	try {
		const info = await handle.stat();
		if (!info.isFile() || info.nlink !== 1 || info.size > remaining)
			throw new Error("Invalid or oversized application file.");
		const bytes = Buffer.alloc(info.size + 1);
		let offset = 0;
		while (offset < bytes.length) {
			const { bytesRead } = await handle.read(
				bytes,
				offset,
				bytes.length - offset,
				offset,
			);
			if (!bytesRead) break;
			offset += bytesRead;
		}
		if (offset !== info.size)
			throw new Error("A file changed while packaging.");
		return bytes.subarray(0, offset);
	} finally {
		await handle.close();
	}
}

export async function packageApplication(
	input: JsonValue,
	path: string,
	cd: Pick<ContinuousDelivery, "authorizer" | "artifacts">,
	ctx: CdContext,
) {
	const app = validateApplication(input);
	const permission = await cd.authorizer.authorize(
		"freight.record",
		{ bindle: app.bindle, origin: "MANIFEST", declarationHash },
		ctx,
	);
	if (!permission.ok)
		throw new Error("Recording this application is denied by policy.");
	const root = await realpath(dirname(path));
	const files = new Map<string, Uint8Array>();
	let remaining = maxBytes;
	for (const name of retainedFiles(app)) {
		const data = await readMember(root, name, remaining);
		remaining -= data.byteLength;
		files.set(name, data);
	}
	if (
		!files.get(app.entry)?.length ||
		app.services?.some((s) => !files.get(`${s.directory}/${s.entry}`)?.length)
	)
		throw new Error("Missing application entry.");
	const index = Buffer.from(JSON.stringify(app));
	if (index.length > 65536)
		throw new Error("Application index exceeds 64 KiB.");
	const artifacts = [
		await cd.artifacts.put(
			canonical,
			{
				name: "application.declaration",
				kind: ArtifactKind.SOURCE_TREE,
				mediaType: "application/json",
			},
			ctx,
		),
		await cd.artifacts.put(
			index,
			{
				name: "application.index",
				kind: ArtifactKind.PACKAGE,
				mediaType: "application/json",
			},
			ctx,
		),
	];
	for (const [name, data] of files)
		artifacts.push(
			await cd.artifacts.put(
				data,
				{
					name: `files/${name}`,
					kind: ArtifactKind.PACKAGE,
					mediaType: "application/octet-stream",
				},
				ctx,
			),
		);
	return create(FreightManifestRecordSchema, {
		schemaVersion: "hobo.freight-manifest/v1",
		bindle: app.bindle,
		...(app.migrationId && { labels: { [MIGRATION_LABEL]: app.migrationId } }),
		declarationHash,
		artifacts,
	});
}

export const BINDLE_DESCRIPTOR = "hobo.application.json";

export async function readApplication(
	manifest: FreightManifestRecord,
	store: Pick<ArtifactStore, "get">,
): Promise<ApplicationBundle> {
	if (manifest.declarationHash !== declarationHash)
		throw new Error("Application declaration mismatch.");
	const members = new Map(manifest.artifacts.map((a) => [a.name, a]));
	async function load(name: string, limit: number) {
		const ref = members.get(name);
		const digest = ref && parseDigest(ref.digest);
		if (
			!ref ||
			!digest ||
			ref.kind !==
				(name === "application.declaration"
					? ArtifactKind.SOURCE_TREE
					: ArtifactKind.PACKAGE) ||
			ref.sizeBytes > BigInt(limit)
		)
			throw new Error("Missing or oversized application artifact.");
		const data = await store.get(digest);
		if (
			!data ||
			data.byteLength > limit ||
			BigInt(data.byteLength) !== ref.sizeBytes ||
			sha256Digest(data) !== digest
		)
			throw new Error("Application artifact verification failed.");
		return data;
	}
	if (
		sha256Digest(await load("application.declaration", canonical.length)) !==
		declarationHash
	)
		throw new Error("Invalid application declaration.");
	const app = validateApplication(
		parseJsonValue(
			new TextDecoder("utf-8", { fatal: true }).decode(
				await load("application.index", 65536),
			),
		),
	);
	if (
		manifest.bindle !== app.bindle ||
		(manifest.labels[MIGRATION_LABEL] !== app.migrationId &&
			!app.files.includes(BINDLE_DESCRIPTOR)) ||
		manifest.artifacts.length !== retainedFiles(app).length + 2
	)
		throw new Error("Application membership mismatch.");
	let remaining = maxBytes;
	const files = new Map<string, Uint8Array>();
	for (const name of retainedFiles(app)) {
		const bytes = await load(`files/${name}`, remaining);
		remaining -= bytes.byteLength;
		files.set(name, bytes);
	}
	const entry = files.get(app.entry);
	if (!entry?.length) throw new Error("Missing application entry.");
	const descriptor = files.get(BINDLE_DESCRIPTOR);
	if (!descriptor) return { spec: app, files, entry };
	if (app.services || descriptor.byteLength > 65536)
		throw new Error("Invalid retained Bindle descriptor.");
	const declared = validateApplication(
		parseJsonValue(
			new TextDecoder("utf-8", { fatal: true }).decode(descriptor),
		),
	);
	const migration = manifest.labels[MIGRATION_LABEL] ?? app.migrationId;
	const payload = retainedFiles(declared);
	if (
		declared.bindle !== app.bindle ||
		declared.version !== app.version ||
		declared.kind !== app.kind ||
		declared.arch !== app.arch ||
		declared.entry !== app.entry ||
		declared.platform !== app.platform ||
		(migration !== undefined && declared.migrationId !== migration) ||
		(app.migrationId !== undefined &&
			declared.migrationId !== app.migrationId) ||
		payload.length + 1 !== files.size ||
		payload.some((name) => name === BINDLE_DESCRIPTOR || !files.has(name))
	)
		throw new Error("Retained Bindle does not match the reviewed application.");
	return { spec: declared, files, entry };
}
