import { create } from "@bufbuild/protobuf";
import { type JsonValue, parseBudgetPolicyDocumentJson } from "@hobo/core";
import { ArtifactKind, ArtifactRefSchema } from "../../_generated/cd_pb.js";
import { canonicalJson } from "../../freight/canonical.js";
import type { CdContext, Digest, Outcome } from "../../ports.js";
import {
	type SourceAssurance,
	type SourceAssuranceDeps,
	verifySourceAssurance,
} from "../../provenance/assurance.js";
import {
	header,
	SOURCE_HTTP_MAX_ARTIFACT_BYTES,
	upstreamInvalid,
} from "../http.js";
import {
	field,
	isDigest,
	isNumeric,
	latin1Bytes,
	list,
	sha256Digest,
	text,
} from "../json.js";
import { refuse, SOURCE_REASON } from "../reasons.js";
import {
	resolveSourceArtifact,
	type SourceResolutionBindings,
	type SourceResolutionInput,
	type SourceResolutionResult,
} from "../resolution.js";
import type { AttestingDriver } from "../types.js";
import type { Registry } from "./oci.js";

const manifestType = "application/vnd.oci.image.manifest.v1+json";
const indexType = "application/vnd.oci.image.index.v1+json";
const configType = "application/vnd.oci.image.config.v1+json";
const emptyType = "application/vnd.oci.empty.v1+json";
const imageTypes = new Set([
	"application/vnd.oci.image.layer.v1.tar",
	"application/vnd.oci.image.layer.v1.tar+gzip",
	"application/vnd.oci.image.layer.v1.tar+zstd",
]);
const maxChunk = 4 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export type OciDescriptor = Readonly<{
	digest: Digest;
	size: number;
	mediaType: string;
}>;
export type OciSelection =
	| Readonly<{
			kind: "image";
			os: string;
			architecture: string;
			variant?: string;
	  }>
	| Readonly<{ kind: "artifact"; artifactType: string; mediaType: string }>;
export type OciResolutionBindings = SourceResolutionBindings & {
	readonly publisher: Omit<SourceAssuranceDeps, "tenant" | "artifacts">;
};
export type OciResolution = Readonly<{
	receipt: Digest;
	selection: OciSelection;
	repository: string;
	index?: Digest;
	manifest: OciDescriptor;
	config: OciDescriptor;
	layers: readonly OciDescriptor[];
	assurance: Extract<SourceAssurance, { level: "producer-verified" }>;
	content: SourceResolutionResult;
}>;
export interface OciDriver extends AttestingDriver {
	resolve(
		input: SourceResolutionInput,
		selection: OciSelection,
		bound: OciResolutionBindings,
		ctx: CdContext,
	): Promise<Outcome<OciResolution>>;
}

function invalid(message: string) {
	return upstreamInvalid("oci", message);
}

function descriptor(value: JsonValue | undefined): OciDescriptor | undefined {
	const digest = text(value, "digest");
	const size = field(value, "size");
	const mediaType = text(value, "mediaType");
	if (
		!digest ||
		!isDigest(digest) ||
		!mediaType ||
		!isNumeric(size) ||
		!Number.isSafeInteger(size) ||
		size <= 0 ||
		size > SOURCE_HTTP_MAX_ARTIFACT_BYTES ||
		field(value, "urls") !== undefined ||
		field(value, "data") !== undefined
	)
		return;
	return { digest, size, mediaType };
}

function matchesPlatform(
	doc: JsonValue | undefined,
	selection: Extract<OciSelection, { kind: "image" }>,
) {
	return (
		!!selection.os &&
		!!selection.architecture &&
		text(doc, "os") === selection.os &&
		text(doc, "architecture") === selection.architecture &&
		text(doc, "variant") === selection.variant
	);
}

function matches(entry: JsonValue, selection: OciSelection) {
	if (text(entry, "mediaType") !== manifestType) return false;
	if (selection.kind === "artifact")
		return text(entry, "artifactType") === selection.artifactType;
	return (
		field(entry, "artifactType") === undefined &&
		matchesPlatform(field(entry, "platform"), selection)
	);
}

async function part(
	registry: Registry,
	desc: OciDescriptor,
	offset: number,
	signal: AbortSignal,
): Promise<Outcome<Uint8Array>> {
	const end = Math.min(desc.size, offset + maxChunk) - 1;
	const request = {
		url: registry.url(`/blobs/${desc.digest}`),
		headers: { accept: desc.mediaType, range: `bytes=${offset}-${end}` },
		maxResponseBytes: desc.size - offset,
	};
	let response = await registry.read(request);
	if (
		!response.ok &&
		response.reasons[0]?.code === SOURCE_REASON.unreachable &&
		!signal.aborted
	)
		response = await registry.read(request);
	if (!response.ok) return response;
	const { status, body } = response.value;
	const bytes = latin1Bytes(body);
	const last = offset + body.length - 1;
	if (!bytes?.length || signal.aborted || last >= desc.size)
		return invalid("invalid blob length");
	if (status === 206) {
		if (
			last > end ||
			header(response.value, "content-range") !==
				`bytes ${offset}-${last}/${desc.size}`
		)
			return invalid("blob range differs from requested descriptor");
	} else if (status !== 200 || offset !== 0 || bytes.length !== desc.size)
		return invalid("incomplete blob");
	return { ok: true, value: bytes };
}

async function resolveDescriptor(
	driver: OciDriver,
	registry: Registry,
	input: SourceResolutionInput,
	bound: OciResolutionBindings,
	ctx: CdContext,
	desc: OciDescriptor,
	name: string,
	bytes?: Uint8Array,
	kind: ArtifactKind = ArtifactKind.PACKAGE,
) {
	const ref = create(ArtifactRefSchema, {
		name,
		kind,
		digest: desc.digest,
		coordinate: `${input.subscription.locator}@${desc.digest}`,
		sizeBytes: BigInt(desc.size),
		mediaType: desc.mediaType,
		ecosystem: "oci",
	});
	const origin = new URL(registry.url("/")).origin;
	const artifact = { ...input.artifact, artifact: ref };
	return resolveSourceArtifact(
		{
			...driver,
			resolution: {
				lookup: async () => ({ ok: true, value: ref }),
				async stream({ signal }) {
					if (
						signal.aborted ||
						!bound.allowsOrigin(origin, { ...input, artifact })
					)
						return refuse(
							SOURCE_REASON.unauthorized,
							"OCI origin denied",
							"Check the registry grant.",
						);
					const first = bytes
						? ({ ok: true, value: bytes } as const)
						: await part(registry, desc, 0, signal);
					if (!first.ok) return first;
					let offset = first.value.length;
					let pages = 1;
					const body = new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(first.value);
						},
						async pull(controller) {
							if (offset === desc.size) {
								controller.close();
								return;
							}
							if (
								signal.aborted ||
								++pages > 256 ||
								!(await bound.authorize({ ...input, artifact }, ctx))
							)
								throw new Error("OCI read stopped");
							const next = await part(registry, desc, offset, signal);
							if (!next.ok) throw new Error("OCI stream interrupted");
							controller.enqueue(next.value);
							offset += next.value.length;
						},
					});
					return { ok: true, value: { origin, body } };
				},
			},
		},
		{ ...input, artifact },
		ctx,
		bound,
	);
}

async function publisher(
	driver: OciDriver,
	input: SourceResolutionInput,
	bound: OciResolutionBindings,
	ctx: CdContext,
	manifest: SourceResolutionResult,
): Promise<
	Outcome<{ assurance: OciResolution["assurance"]; evidence: Digest[] }>
> {
	const found = await driver.attestations(
		{ ...input, artifact: { ...input.artifact, artifact: manifest.artifact } },
		ctx,
	);
	if (!found.ok) return found;
	for (const material of found.value) {
		if (!material.bundle) continue;
		const proof = await verifySourceAssurance(
			{ ...bound.publisher, tenant: bound.tenant, artifacts: bound.artifacts },
			{ ...manifest, ...material },
			ctx,
		);
		if (!proof.ok || proof.value.level !== "producer-verified") continue;
		const evidence: Digest[] = [];
		for (const [name, data] of [
			["statement", material.statement],
			["bundle", material.bundle],
		] as const) {
			if (input.signal.aborted || !(await bound.authorize(input, ctx)))
				return invalid("publisher access withdrawn");
			const saved = await bound.artifacts.put(
				data,
				{ name, kind: ArtifactKind.PACKAGE, mediaType: "application/json" },
				ctx,
			);
			const key = sha256Digest(data);
			if (saved.digest !== key)
				return invalid("signer evidence was not retained");
			evidence.push(key);
		}
		return { ok: true, value: { assurance: proof.value, evidence } };
	}
	return refuse(
		SOURCE_REASON.provenanceRejected,
		"OCI publisher evidence was not verified",
		"Supply a trusted signature for the selected manifest.",
	);
}

export async function resolveOciSelection(
	driver: OciDriver,
	registry: Registry,
	input: SourceResolutionInput,
	selection: OciSelection,
	bound: OciResolutionBindings,
	ctx: CdContext,
): Promise<Outcome<OciResolution>> {
	try {
		const root = input.artifact.artifact;
		const repository = input.subscription.locator;
		if (
			!ctx.tenant ||
			!ctx.principal.id ||
			ctx.tenant !== bound.tenant ||
			input.signal.aborted ||
			ctx.signal?.aborted ||
			input.subscription.kind !== driver.kind ||
			input.artifact.subscription !== input.subscription.name ||
			input.source !== input.artifact.source ||
			!root ||
			!isDigest(root.digest) ||
			root.coordinate !== `${repository}@${root.digest}` ||
			root.ecosystem !== "oci" ||
			bound.publisher.policy.required !== "producer-verified" ||
			!bound.allowsOrigin(new URL(registry.url("/")).origin, input) ||
			!(await bound.authorize(input, ctx))
		)
			return refuse(
				SOURCE_REASON.unauthorized,
				"OCI resolution denied",
				"Check the pinned subscription, registry and publisher policy.",
			);
		const parent = await registry.manifest(root.digest);
		if (!parent.ok) return parent;
		const rootDocument = parseBudgetPolicyDocumentJson(
			utf8.decode(parent.value.bytes),
		);
		if (
			field(rootDocument, "schemaVersion") !== 2 ||
			(root.sizeBytes !== 0n &&
				root.sizeBytes !== BigInt(parent.value.bytes.length)) ||
			root.mediaType !== parent.value.mediaType
		)
			return invalid("unexpected OCI manifest format");
		let index: Digest | undefined;
		let selected = parent.value;
		if (selected.mediaType === indexType) {
			index = root.digest;
			const choices = list(rootDocument, "manifests").filter((item) =>
				matches(item, selection),
			);
			const child = descriptor(choices[0]);
			if (choices.length !== 1 || !child)
				return invalid(
					"select exactly one authorized OCI artifact or platform",
				);
			const result = await resolveDescriptor(
				driver,
				registry,
				input,
				bound,
				ctx,
				{ digest: index, size: selected.bytes.length, mediaType: indexType },
				"oci.index",
				selected.bytes,
			);
			if (!result.ok) return result;
			const manifest = await registry.manifest(child.digest);
			if (!manifest.ok) return manifest;
			if (
				manifest.value.bytes.length !== child.size ||
				manifest.value.mediaType !== child.mediaType
			)
				return invalid("index descriptor mismatch");
			selected = manifest.value;
		}
		const { digest, bytes, mediaType } = selected;
		const document = index
			? parseBudgetPolicyDocumentJson(utf8.decode(bytes))
			: rootDocument;
		const config = descriptor(field(document, "config"));
		const layers: OciDescriptor[] = [];
		const artifactType = field(document, "artifactType");
		if (
			!isDigest(digest) ||
			mediaType !== manifestType ||
			field(document, "schemaVersion") !== 2 ||
			!config
		)
			return invalid("invalid OCI manifest or config");
		if (selection.kind === "image") {
			if (
				artifactType !== undefined ||
				config.mediaType !== configType ||
				config.size > maxChunk
			)
				return invalid("artifact cannot run as an image");
		} else if (
			selection.kind !== "artifact" ||
			!/^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/i.test(selection.artifactType) ||
			artifactType !== selection.artifactType ||
			config.mediaType !== emptyType ||
			config.size !== 2 ||
			imageTypes.has(selection.mediaType)
		)
			return invalid("unsupported OCI artifact type");
		let budget = 512 * 1024 * 1024 - config.size;
		for (const item of list(document, "layers")) {
			const layer = descriptor(item);
			if (
				!layer ||
				layers.length >= 128 ||
				layer.size > budget ||
				!(selection.kind === "image"
					? imageTypes.has(layer.mediaType)
					: layer.mediaType === selection.mediaType)
			)
				return invalid("unsupported or oversized layer");
			budget -= layer.size;
			layers.push(layer);
		}
		if (
			!layers.length ||
			(selection.kind === "artifact" && layers.length !== 1)
		)
			return invalid("ambiguous or missing layer");
		const manifest = { digest, mediaType, size: bytes.length };
		const resolved = await resolveDescriptor(
			driver,
			registry,
			input,
			bound,
			ctx,
			manifest,
			"oci.manifest",
			bytes,
			selection.kind === "image"
				? ArtifactKind.OCI_IMAGE
				: ArtifactKind.PACKAGE,
		);
		if (!resolved.ok) return resolved;
		const signed = await publisher(driver, input, bound, ctx, resolved.value);
		if (!signed.ok) return signed;
		const settings = await resolveDescriptor(
			driver,
			registry,
			input,
			bound,
			ctx,
			config,
			"oci.config",
		);
		if (!settings.ok) return settings;
		const data = await bound.artifacts.get(config.digest);
		if (!data) return invalid("missing OCI config");
		const configText = utf8.decode(data);
		if (
			selection.kind === "image"
				? !matchesPlatform(parseBudgetPolicyDocumentJson(configText), selection)
				: configText !== "{}"
		)
			return invalid("config does not match authorized content");
		let content = resolved.value;
		for (const [position, layer] of layers.entries()) {
			const output = await resolveDescriptor(
				driver,
				registry,
				input,
				bound,
				ctx,
				layer,
				`oci.layer.${position}`,
			);
			if (!output.ok) return output;
			if (selection.kind === "artifact") content = output.value;
		}
		if (
			input.signal.aborted ||
			ctx.signal?.aborted ||
			!(await bound.authorize(input, ctx)) ||
			signed.value.assurance.expiresAt <= ctx.now() ||
			signed.value.assurance.policyVersion !== bound.publisher.policy.version
		)
			return invalid("OCI access or proof expired");
		const record = {
			v: 1,
			repository,
			manifest,
			config,
			layers,
			kind: selection.kind,
			subject: content.artifact.digest,
		};
		const identity =
			selection.kind === "image"
				? {
						...record,
						os: selection.os,
						architecture: selection.architecture,
						variant: selection.variant ?? "",
					}
				: { ...record, artifactType: selection.artifactType };
		const encoded = new TextEncoder().encode(
			canonicalJson(index ? { ...identity, index } : identity),
		);
		const receipt = sha256Digest(encoded);
		const pinned = await bound.artifacts.put(
			encoded,
			{
				kind: ArtifactKind.PACKAGE,
				name: "oci.selection",
				mediaType: "application/json",
			},
			ctx,
		);
		if (
			pinned.digest !== receipt ||
			input.signal.aborted ||
			!(await bound.authorize(input, ctx))
		)
			return invalid("OCI selection not retained");
		const value = {
			receipt,
			selection,
			repository,
			manifest,
			config,
			layers,
			assurance: signed.value.assurance,
			content: { ...content, evidence: signed.value.evidence },
		};
		return { ok: true, value: index ? { ...value, index } : value };
	} catch {
		return invalid("OCI retrieval incomplete");
	}
}
