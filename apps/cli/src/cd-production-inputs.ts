import { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	ArtifactKind,
	ArtifactRefSchema,
	type CdContext,
	type CredentialResolver,
	type Digest,
	DiscoveredArtifactRecordSchema,
	type Outcome,
	ReasonRecordSchema,
	SelectionStrategy,
	SubscriptionKind,
	SubscriptionRecordSchema,
} from "@hobo/cd-core";
import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import { canonicalJson } from "@hobo/cd-core/boundary";
import type { ApplicationDelivery } from "@hobo/cd-core/compose";
import { parseRelease, releaseId } from "@hobo/cd-core/freight";
import { APPLICATION_DECLARATION_HASH } from "@hobo/cd-core/ingest";
import {
	CI_RESULT_EVENT,
	createGitDriver,
	createHttpIndexDriver,
	type RegistrySourceTransport,
} from "@hobo/cd-core/sources";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import { githubAppInstallationRef } from "@hobo/secrets-locators/github-app";
import { checkCdProductionInputs } from "./_generated/cue/hobo/parse.js";
import type { CdInputCandidate } from "./_generated/cue/hobo/types.js";
import {
	readProductionFile,
	resolveAwsCredential,
} from "./cd-production-authority.js";
import type {
	ApplicationSource,
	ApplicationSources,
} from "./cd-release-sources.js";
import type { CdRuntime, CdRuntimeOptions } from "./cd-runtime.js";
import { registryBinding, sourceOrigins } from "./cd-source-registry.js";
import { isJsonObject, isJsonString } from "./json.js";

type CandidatePin = Readonly<{ candidateId: Digest; releaseId: string }>;
export type ProductionInputs = Readonly<{
	tenant: string;
	credentialRefs: readonly string[];
	runtime: Required<
		Pick<CdRuntimeOptions, "applicationSources" | "trustPolicy">
	> &
		Pick<CdRuntimeOptions, "readCiEvents">;
	inspect(
		app: string,
		source: string,
		ctx: CdContext,
	): Promise<CandidatePin | undefined>;
	adopt(
		runtime: CdRuntime,
		app: string,
		source: string,
		candidateId: string,
		ctx: CdContext,
	): Promise<Outcome<{ releaseId: string }>>;
}>;

const issuer = "https://token.actions.githubusercontent.com";
const hash = (text: string) => sha256Digest(Buffer.from(text));
function invalid(): never {
	throw new Error("Invalid CD release input configuration.");
}
const deny = () => ({
	ok: false as const,
	reasons: [
		create(ReasonRecordSchema, {
			code: "SOURCE_DENIED",
			message: "Release input is not approved.",
			remediation: "Check the tenant, operator session and enrolled candidate.",
		}),
	],
});

function enroll(candidate: CdInputCandidate, authority: Digest) {
	const result = parseRelease(candidate.releaseJson);
	if (!result.ok) invalid();
	const release = result.value;
	const id = releaseId(release);
	const { source, outputs, declarationPath, runId, attempt } = candidate;
	if (
		!outputs?.length ||
		outputs.length !== release.members.length ||
		new Set(outputs.map((item) => item.key)).size !== outputs.length
	)
		invalid();
	const candidateId = hash(canonicalJson([authority, source, id]));
	const members = outputs.map((output) => {
		const member = release.members.find((item) => item.key === output.key);
		const digest =
			member?.subject.case === "content" && parseDigest(member.subject.value);
		if (!member || !digest) invalid();
		const document = parseBudgetPolicyDocumentJson(output.bundleJson);
		if (!isJsonObject(document) || !isJsonObject(document.dsseEnvelope))
			invalid();
		const encoded = document.dsseEnvelope.payload;
		if (!isJsonString(encoded) || !encoded.length) invalid();
		const statement = Buffer.from(encoded, "base64");
		if (statement.toString("base64") !== encoded) invalid();
		const bundle = Buffer.from(output.bundleJson);
		const { key, path, encoding, input } = output;
		const version = member.version ?? release.version;
		if (!input.kind || (input.kind === "npm" && input.version !== version))
			invalid();
		const registry =
			input.kind === "git" || input.kind === "npm" || input.kind === "oci"
				? registryBinding(input)
				: undefined;
		return {
			output,
			registry,
			privateOrigins:
				input.kind === "https"
					? sourceOrigins(input)
					: registry?.privateOrigins,
			version,
			digest,
			evidence: [sha256Digest(bundle), sha256Digest(statement)],
			proof: { key, path, encoding, bundle, statement },
		};
	});
	const isCi = members.some((item) => item.output.input.kind === "ci");
	if (isCi && members.some((item) => item.output.input.kind !== "ci"))
		invalid();
	const delivery: ApplicationDelivery = {
		release,
		runId,
		attempt,
		declarationPath,
		declarationHash: APPLICATION_DECLARATION_HASH,
		outputs: members.map((item) => item.proof),
		source: isCi
			? { kind: "ci" }
			: { kind: "manifest", reference: candidateId },
	};
	return {
		source,
		destination: candidate.destination,
		members,
		delivery,
		app: release.app,
		pin: { candidateId, releaseId: id },
	};
}

type Candidate = ReturnType<typeof enroll>;
type Member = Candidate["members"][number];

function select(
	candidate: Candidate,
	member: Member,
	ctx: CdContext,
	access: ReturnType<ReturnType<typeof registryBinding>["access"]> | undefined,
): ApplicationSource {
	const { source } = candidate;
	const { version, registry } = member;
	const { digest, output } = member;
	const { key: name, mediaType, size, input } = output;
	switch (input.kind) {
		case "https":
			return {
				kind: "https",
				...(member.privateOrigins && { privateOrigins: member.privateOrigins }),
				selection: {
					source,
					name,
					version,
					digest,
					url: input.url,
					size,
					mediaType,
				},
			};
		case "npm":
			if (!registry || !access) return invalid();
			return {
				access,
				kind: "npm",
				source,
				version,
				digest,
				subscription: create(SubscriptionRecordSchema, {
					name,
					kind: SubscriptionKind.PACKAGE_REGISTRY,
					locator: registry.locator,
					credentialRef: registry.credentialRef,
					ecosystem: "npm",
					selection: SelectionStrategy.SEMVER,
					semverRange: version,
				}),
			};
		case "oci": {
			if (!registry || !access) return invalid();
			const { locator, credentialRef } = registry;
			return {
				kind: "oci",
				access,
				selection: {
					kind: "artifact",
					artifactType: input.artifactType,
					mediaType,
				},
				input: {
					source,
					signal: ctx.signal ?? new AbortController().signal,
					subscription: create(SubscriptionRecordSchema, {
						name,
						kind: SubscriptionKind.OCI_REPOSITORY,
						credentialRef,
						locator,
					}),
					artifact: create(DiscoveredArtifactRecordSchema, {
						source,
						subscription: name,
						version,
						artifact: {
							name,
							kind: ArtifactKind.PACKAGE,
							digest: input.manifest,
							coordinate: `${locator}@${input.manifest}`,
							mediaType: "application/vnd.oci.image.manifest.v1+json",
							ecosystem: "oci",
						},
					}),
				},
			};
		}
		default:
			return invalid();
	}
}

export async function openProductionInputs(
	home: string,
	credentials?: CredentialResolver,
	transport?: RegistrySourceTransport,
): Promise<ProductionInputs | undefined> {
	const path = resolve(home, "cd", "release-inputs.json");
	let bytes: Buffer;
	try {
		bytes = await readProductionFile(path);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return;
		return invalid();
	}
	const authority = sha256Digest(bytes);
	const parsed = parseBudgetPolicyDocumentJson(
		new TextDecoder("utf-8", { fatal: true }).decode(bytes),
	);
	const checked = checkCdProductionInputs(parsed);
	if (
		!checked.ok ||
		!isJsonObject(parsed) ||
		parsed.copyAllowed !== true ||
		parsed.mode !== "mirror" ||
		parsed.v !== 1
	)
		invalid();
	const config = checked.value;
	const { tenant, repository, workflow, ref, builderId, maxAgeMs, residency } =
		config;
	const trustedRoot = parseBudgetPolicyDocumentJson(config.trustedRootJson);
	if (!isJsonObject(trustedRoot)) invalid();
	const candidates = config.candidates?.map((item) => enroll(item, authority));
	if (
		!candidates?.length ||
		new Set(candidates.map((item) => item.source)).size !== candidates.length ||
		new Set(candidates.map((item) => item.pin.releaseId)).size !==
			candidates.length
	)
		invalid();
	const active = new AsyncLocalStorage<{
		candidate: Candidate;
		runtime: CdRuntime;
		ctx: CdContext;
	}>();
	const current = () => active.getStore()?.candidate;
	const valid = async (ctx: CdContext) =>
		ctx.tenant === tenant &&
		!!ctx.principal.id.trim() &&
		!ctx.signal?.aborted &&
		(await readProductionFile(path).then(
			(data) => sha256Digest(data) === authority,
			() => false,
		)) &&
		!ctx.signal?.aborted;
	const pick = async (app: string, source: string, ctx: CdContext) =>
		(await valid(ctx))
			? candidates.find((item) => item.app === app && item.source === source)
			: undefined;
	const https = candidates.flatMap((item) =>
		item.members.flatMap(({ output }) =>
			"url" in output.input ? [output.input.url] : [],
		),
	);
	const ciPipelines = new Set(
		candidates.flatMap((item) =>
			item.members.flatMap(({ output }) =>
				output.input.kind === "ci" ? [output.input.pipelineId] : [],
			),
		),
	);
	if (ciPipelines.size > 1) invalid();
	const [ciPipelineId] = ciPipelines;

	const pipeline = ciPipelineId ? { ciPipelineId } : undefined;
	const applicationSources: ApplicationSources = {
		...pipeline,
		sourceCredentials: {
			async resolve(ref, scope) {
				const entry = active.getStore();
				if (
					!entry ||
					!credentials ||
					!(await valid(entry.ctx)) ||
					!entry.candidate.members.some(({ output }) => {
						const item = output.input;
						return (
							item.kind === "s3" &&
							item.credentialRef === ref &&
							scope ===
								`source:s3:${item.account}:https://s3.${item.region}.amazonaws.com/${item.bucket}/${item.prefix}`
						);
					})
				)
					return invalid();
				return resolveAwsCredential(credentials, ref, scope);
			},
		},
		policy: {
			version: authority,
			required: "producer-verified",
			repository,
			workflow,
			ref,
			builderId,
			maxAgeMs,
			signerIdentity: `${repository}/${workflow}@${ref}`,
			issuer,
			clockSkewMs: 0,
		},
		sourceHttp: async () => invalid(),
		httpIndexResolution: {
			approvedPaths: https,
			async privateAccessValid() {
				const entry = active.getStore();
				return !!entry && (await valid(entry.ctx));
			},
			async trustedDigest(request, ctx) {
				const candidate = current();
				if (
					!candidate ||
					request.source !== candidate.source ||
					!(await valid(ctx))
				)
					return;
				return candidate.members.find(
					({ output, version }) =>
						version === request.version &&
						"url" in output.input &&
						output.input.url === request.url,
				)?.digest;
			},
		},
		async select(reference, key, ctx) {
			const candidate = current();
			if (
				!candidate ||
				reference !== candidate.pin.candidateId ||
				!(await valid(ctx))
			)
				return;
			const member = candidate.members.find((item) => item.output.key === key);
			if (!member) return;
			const { output, digest, registry } = member;
			const access = registry?.access(
				async () => current() === candidate && (await valid(ctx)),
				credentials,
				ctx.signal,
				transport,
			);
			const { input } = output;
			if (input.kind === "s3") {
				const {
					region,
					bucket,
					account,
					prefix,
					credentialRef,
					key,
					versionId,
				} = input;
				const location = {
					region,
					bucket,
					account,
					prefix,
					credentialRef,
					endpoint: `https://s3.${region}.amazonaws.com`,
				};
				return {
					kind: "s3",
					location,
					selection: { key, versionId, digest },
					access: {
						fetch: globalThis.fetch,
						maxObjectBytes: output.size,
						authorize: async (request, signal) =>
							!signal.aborted &&
							request.account === account &&
							request.prefix === prefix &&
							request.bucket === bucket &&
							request.region === region &&
							request.credentialRef === credentialRef &&
							request.endpoint === location.endpoint &&
							(await valid(ctx)),
					},
				};
			}
			if (input.kind === "github") {
				const { repositoryId, installationId, tag, releaseId, assetId, name } =
					input;
				const credentialRef = githubAppInstallationRef(
					repository.slice("https://github.com/".length),
				);
				return {
					kind: "github",
					pin: {
						digest,
						asset: {
							releaseId,
							assetId,
							tag,
							repositoryId,
							name,
							size: output.size,
							immutable: true,
							prerelease: false,
							draft: false,
							publishedDigest: digest,
						},
					},
					binding: {
						credentialRef,
						repositoryId,
						installationId,
						fetchImpl: globalThis.fetch,
						async resolveInstallation(requested, signal) {
							if (
								requested !== credentialRef ||
								!credentials ||
								signal.aborted ||
								!(await valid(ctx))
							)
								return invalid();
							const { token } = await credentials.resolve(
								credentialRef,
								`cd-release-asset:${installationId}:${repositoryId}`,
							);
							if (!token || signal.aborted || !(await valid(ctx)))
								return invalid();
							return { token, credentialRef, installationId, contents: "read" };
						},
					},
				};
			}
			if (input.kind === "git") {
				if (!registry || !access) return invalid();
				const { source } = candidate;
				const signal = ctx.signal ?? new AbortController().signal;
				const subscription = create(SubscriptionRecordSchema, {
					kind: SubscriptionKind.GIT_REPOSITORY,
					credentialRef: registry.credentialRef,
					name: key,
					locator: input.repository,
					branch: input.branch,
				});
				const found = await createGitDriver(access).discover(
					{ source, subscription, signal },
					ctx,
				);
				const artifact =
					found.ok &&
					found.value.artifacts.find((item) => item.commit === input.commit);
				const { httpIndexResolution } = applicationSources;
				if (!artifact || !httpIndexResolution) return;
				return {
					kind: "git",
					access,
					releaseId: candidate.pin.releaseId,
					input: { source, subscription, artifact, signal },
					selection: { kind: "declaration", path: input.path },
					evidence: {
						proof: async (item) =>
							candidate.members.find((m) => m.digest === item.digest)?.proof,
						async external(url, expected, _ctx, memberKey) {
							const linked = candidate.members.find(
								(m) =>
									m.output.key === memberKey &&
									m.digest === expected &&
									m.output.input.kind === "git" &&
									m.output.input.url === url,
							);
							if (!linked) return;
							const { privateOrigins } = linked;
							const driver = createHttpIndexDriver({
								httpIndexResolution: {
									...httpIndexResolution,
									approvedPaths: [url],
									...(privateOrigins && { privateOrigins }),
								},
							});
							const { key: name, mediaType, size } = linked.output;
							const { version } = linked;
							return {
								driver,
								input: {
									source,
									signal,
									subscription: create(SubscriptionRecordSchema, {
										kind: SubscriptionKind.HTTP_INDEX,
										name,
										locator: url,
									}),
									artifact: create(DiscoveredArtifactRecordSchema, {
										source,
										subscription: name,
										version,
										artifact: {
											name,
											kind: ArtifactKind.PACKAGE,
											digest: expected,
											sizeBytes: BigInt(size),
											coordinate: url,
											mediaType,
											ecosystem: "http",
										},
									}),
								},
							};
						},
					},
				};
			}
			return select(candidate, member, ctx, access);
		},
		async authorize(request, ctx) {
			const candidate = current();
			return (
				!!candidate &&
				candidate.source === request.source &&
				(await valid(ctx)) &&
				candidate.members.some(
					({ output, registry }) =>
						("url" in output.input &&
							request.subscription.locator === output.input.url) ||
						(!!registry &&
							request.subscription.locator === registry.locator &&
							request.subscription.credentialRef === registry.credentialRef),
				)
			);
		},
		allowsOrigin(origin, request) {
			return !!current()?.members.some(
				({ output, registry }) =>
					("url" in output.input &&
						request.subscription.locator === output.input.url &&
						new URL(output.input.url).origin === origin) ||
					(!!registry &&
						request.subscription.locator === registry.locator &&
						registry.origin === origin),
			);
		},
		async verifyReleaseSelection(value, ctx) {
			const scope = active.getStore();
			if (!scope || !(await valid(ctx)) || value.selection.kind !== "manifest")
				return false;
			const { candidate, runtime } = scope;
			const id = releaseId(value.release);
			if (
				id !== candidate.pin.releaseId ||
				value.bindings.length !== candidate.members.length ||
				!candidate.members.every((item) =>
					value.bindings.some(
						(binding) =>
							binding.key === item.output.key &&
							binding.evidenceRefs.length === 1,
					),
				)
			)
				return false;
			const evidence = value.bindings
				.flatMap((binding) => binding.evidenceRefs)
				.sort();
			if (value.selection.ref !== hash(canonicalJson([id, ...evidence])))
				return false;
			for (const { proof, digest, output } of candidate.members) {
				if (
					(await runtime.cd.artifacts.get(digest))?.byteLength !== output.size
				)
					return false;
				for (const [name, bytes] of [
					["statement", proof.statement],
					["bundle", proof.bundle],
				] as const) {
					const stored = await runtime.cd.artifacts.put(
						bytes,
						{ name, kind: ArtifactKind.PACKAGE, mediaType: "application/json" },
						ctx,
					);
					if (stored.digest !== sha256Digest(bytes)) return false;
				}
			}
			return valid(ctx);
		},
		retention: {
			residency,
			async receipt(id, key, ctx) {
				if (!(await valid(ctx))) return;
				const candidate = candidates.find((item) => item.pin.releaseId === id);
				const member = candidate?.members.find(
					(item) => item.output.key === key,
				);
				if (!candidate || !member) return;
				const { digest, evidence, output } = member;
				return {
					destination: candidate.destination,
					source: {
						origin: hash(canonicalJson([candidate.pin.candidateId, key])),
						evidence,
						artifact: create(ArtifactRefSchema, {
							name: key,
							kind: ArtifactKind.PACKAGE,
							digest,
							sizeBytes: BigInt(output.size),
							mediaType: output.mediaType,
						}),
					},
				};
			},
			async authorize(scope, ctx) {
				if (!(await valid(ctx))) return;
				const candidate = candidates.find(
					(item) =>
						item.pin.releaseId === scope.releaseId &&
						item.app === scope.app &&
						item.destination === scope.destination,
				);
				if (!candidate) return;
				const member = candidate.members.find(
					(item) =>
						hash(
							canonicalJson([candidate.pin.candidateId, item.output.key]),
						) === scope.origin,
				);
				if (!member) return;
				return {
					mode: "mirror",
					copyAllowed: true,
					residency,
					origin: scope.origin,
					digest: member.digest,
					signerEvidence: member.evidence,
					dependencies: [],
				};
			},
		},
	};
	async function* readCiEvents(after: string | undefined, signal: AbortSignal) {
		const entry = active.getStore();
		if (
			after ||
			!entry ||
			entry.candidate.delivery.source.kind !== "ci" ||
			!(await valid(entry.ctx))
		)
			return;
		for await (const { event } of entry.runtime.store.readAll({
			tenant,
			filter: { type: CI_RESULT_EVENT },
		})) {
			if (
				signal.aborted ||
				event.tenant !== tenant ||
				event.type !== CI_RESULT_EVENT ||
				!isJsonObject(event.data)
			)
				return;
			yield {
				cursor: String(event.seq),
				type: event.type,
				data: event.data,
			};
		}
	}
	const readers = ciPipelineId ? { readCiEvents } : undefined;
	return {
		tenant,
		credentialRefs: [],
		runtime: {
			...readers,
			applicationSources,
			trustPolicy: { sigstore: { trustedRoot, issuers: [issuer] } },
		},
		async inspect(app, source, ctx) {
			return (await pick(app, source, ctx))?.pin;
		},
		async adopt(runtime, app, source, candidateId, ctx) {
			const candidate = await pick(app, source, ctx);
			const adopt = runtime.cd.adoptDelivery;
			if (
				!candidate ||
				candidate.pin.candidateId !== candidateId ||
				runtime.ctx.tenant !== tenant ||
				!adopt
			)
				return deny();
			const result = await active.run({ candidate, runtime, ctx }, () =>
				adopt(candidate.delivery, ctx),
			);
			if (!result.ok) return result;
			if (
				!result.value.release ||
				releaseId(result.value.release) !== candidate.pin.releaseId
			)
				return deny();
			return { ok: true, value: { releaseId: candidate.pin.releaseId } };
		},
	};
}
