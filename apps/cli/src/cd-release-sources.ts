import { create } from "@bufbuild/protobuf";
import {
	ArtifactKind,
	type ArtifactStore,
	type CdBase,
	type CdContext,
	type CdFactories,
	type CredentialResolver,
	type Digest,
	type FreightId,
	FreightOrigin,
	type Outcome,
	ReasonRecordSchema,
	type Refusal,
	SelectionStrategy,
	type SubscriptionRecord,
} from "@hobo/cd-core";
import {
	isArtifactStoreError,
	parseDigest,
	type ReleaseRetention,
	type ReleaseRetentionDeps,
	type ReleaseRetentionRequest,
	readArchive,
	sha256Digest,
	verifyReleaseRetention,
} from "@hobo/cd-core/artifacts";
import type {
	CdComposeAdapters,
	ComposedContinuousDelivery,
	ReleaseIntakeDeps,
} from "@hobo/cd-core/compose";
import {
	freightIdentity,
	releaseId as identity,
	type ReleaseBindingRecord,
	ReleaseBindingRecordSchema,
	type ReleaseMemberRecord,
} from "@hobo/cd-core/freight";
import {
	APPLICATION_DECLARATION_HASH,
	canonicalFileIndex,
	fileIndexDigest,
} from "@hobo/cd-core/ingest";
import { createProvenanceVerifier } from "@hobo/cd-core/provenance";
import {
	createGitDriver,
	createHttpIndexDriver,
	createOciDriver,
	createSubscriptionDrivers,
	type GitReleaseBindings,
	type GitReleaseSelection,
	type HttpIndexResolution,
	type HttpsSelection,
	type OciSelection,
	type PrivateSourceOrigins,
	parseSemver,
	parseSemverRange,
	resolveHttpsSelection,
	type SourceResolutionBindings,
	type SourceResolutionInput,
	type SourceResolutionResult,
} from "@hobo/cd-core/sources";
import {
	createRegistrySources,
	type NpmContent,
} from "@hobo/cd-package-registries/sources";
import {
	createS3SourceReader,
	type S3SourceDependencies,
	type S3SourceLocation,
	type S3SourceSelection,
} from "@hobo/cd-s3";
import { sourceAdapterFactories } from "@hobo/cd-source-adapters";
import {
	createGithubReleaseSource,
	GithubReleaseAssetError,
	type GithubReleasePin,
	type GithubReleaseSourceOptions,
} from "@hobo/cloud-github";
import type { HttpTransport, JsonObject } from "@hobo-labs/core";
import { type ApplicationBundle, readApplication } from "./cd-application.js";

type RegistryAccess = Readonly<{
	http: HttpTransport;
	credentials: CredentialResolver;
	allowsTokenRealm?: (registry: string, realm: string) => boolean;
	readTarball: NonNullable<NpmContent["readTarball"]>;
}>;

export type ApplicationSource =
	| Readonly<{
			kind: "https";
			selection: HttpsSelection;
			privateOrigins?: PrivateSourceOrigins;
	  }>
	| Readonly<{
			kind: "oci";
			access?: RegistryAccess;
			input: SourceResolutionInput;
			selection: OciSelection;
	  }>
	| Readonly<{
			kind: "npm";
			access?: RegistryAccess;
			source: string;
			subscription: SubscriptionRecord;
			version: string;
			digest: Digest;
	  }>
	| Readonly<{
			kind: "github";
			binding: GithubReleaseSourceOptions;
			pin: GithubReleasePin;
	  }>
	| Readonly<{
			kind: "s3";
			location: S3SourceLocation;
			selection: S3SourceSelection;
			access: Omit<S3SourceDependencies, "now" | "credentials">;
	  }>
	| Readonly<{
			kind: "git";
			access?: RegistryAccess;
			releaseId: string;
			input: SourceResolutionInput;
			selection: GitReleaseSelection;
			evidence: Pick<GitReleaseBindings, "external" | "proof">;
	  }>;

type Retention = Pick<
	ReleaseRetentionDeps,
	"residency" | "authorize" | "revalidate"
> &
	Readonly<{
		receipt(
			id: string,
			key: string,
			ctx: CdContext,
		): Promise<
			| Readonly<{ destination: string; source: SourceResolutionResult }>
			| undefined
		>;
	}>;

export type ApplicationSources = Pick<
	ReleaseIntakeDeps,
	"policy" | "ciPipelineId"
> &
	Pick<SourceResolutionBindings, "authorize" | "allowsOrigin"> &
	Readonly<{
		verifyReleaseSelection: NonNullable<
			CdComposeAdapters["verifyReleaseSelection"]
		>;
		select(
			reference: Digest,
			key: string,
			ctx: CdContext,
		): Promise<ApplicationSource | undefined>;
		retention: Retention;
		httpIndexResolution?: HttpIndexResolution;
		sourceHttp?: HttpTransport;
		sourceCredentials?: CredentialResolver;
		npm?: Pick<NpmContent, "readTarball" | "maxBytes">;
	}>;

function refuse(code: string, message: string): Refusal {
	return {
		ok: false,
		reasons: [
			create(ReasonRecordSchema, {
				code,
				message,
				remediation:
					"Check the approved release, signed declaration, source access and retained digests.",
			}),
		],
	};
}
const missing = () =>
	refuse("SOURCE_PENDING", "The selected release artifact is unavailable.");
const mismatch = () =>
	refuse(
		"INTEGRITY_MISMATCH",
		"The retained release differs from the approved content.",
	);
const denied = () =>
	refuse(
		"SOURCE_DENIED",
		"The selected release is outside the approved scope.",
	);

type Host = CdBase &
	Readonly<{
		http: HttpTransport;
		credentials: CredentialResolver;
		trustPolicy: JsonObject;
		artifacts: () => ArtifactStore;
	}>;

type GitIntake = (
	cd: ComposedContinuousDelivery,
	ctx: CdContext,
	reference: Digest,
	memberKey: string,
) => ReturnType<ComposedContinuousDelivery["releases"]["record"]>;
type SourceBindings = Readonly<{
	factories: Pick<
		CdFactories,
		"createSubscriptionDrivers" | "createFreightSources"
	>;
	adapters: Pick<
		CdComposeAdapters,
		"registrySources" | "releaseIntake" | "verifyReleaseSelection"
	>;
	adoptDirectory: GitIntake;
}>;
export type AdoptGitDirectory = (
	reference: Digest,
	memberKey: string,
) => ReturnType<GitIntake>;
export function bindApplicationSources(
	options: ApplicationSources,
	host: Host,
): SourceBindings {
	const { tenant } = host;
	const credentials = options.sourceCredentials ?? host.credentials;
	const http = options.sourceHttp ?? host.http;
	const client = { http, credentials };
	const { policy, ciPipelineId, httpIndexResolution } = options;
	const registries = (access?: RegistryAccess) =>
		createRegistrySources({
			...options.npm,
			...(access && { readTarball: access.readTarball }),
			tenant,
			store: {
				put: (bytes, meta, ctx) => host.artifacts().put(bytes, meta, ctx),
			},
		});
	const registrySources = registries();
	const provenance = createProvenanceVerifier(host);
	const oci = createOciDriver({ ...client, registrySources });
	const git = createGitDriver(client);
	const npm = registrySources.createPackageDriver(client);
	function resolution(): SourceResolutionBindings {
		return {
			tenant,
			artifacts: host.artifacts(),
			authorize: options.authorize,
			allowsOrigin: options.allowsOrigin,
		};
	}
	const resolveGit = (
		request: Extract<ApplicationSource, { kind: "git" }>,
		ctx: CdContext,
	) =>
		(request.access ? createGitDriver(request.access) : git).resolveRelease(
			request.input,
			request.selection,
			{
				...request.evidence,
				sources: resolution(),
				assurance: { tenant, policy, provenance },
			},
			ctx,
		);
	const adoptDirectory: GitIntake = async (cd, ctx, reference, key) => {
		if (
			!ctx.tenant ||
			ctx.tenant !== tenant ||
			ctx.signal?.aborted ||
			!parseDigest(reference)
		)
			return denied();
		try {
			const request = await options.select(reference, key, ctx);
			if (request?.kind !== "git") return denied();
			const found = await resolveGit(request, ctx);
			if (!found.ok) return found;
			const { release, releaseId, directories, assurance } = found.value;
			const normalized = directories.get(key);
			if (
				!normalized ||
				release.members.length !== 1 ||
				normalized.releaseId !== releaseId ||
				request.releaseId !== releaseId
			)
				return mismatch();
			const approved = async () =>
				assurance.length > 0 &&
				assurance.every(
					(proof) =>
						proof.level === "producer-verified" &&
						proof.expiresAt > ctx.now() &&
						proof.policyVersion === policy.version,
				) &&
				!ctx.signal?.aborted &&
				!request.input.signal.aborted &&
				(await options.authorize(request.input, ctx));
			if (!(await approved())) return denied();
			const freight = await cd.freight.record(
				{
					manifest: normalized.manifest,
					origin: FreightOrigin.SOURCE_DISCOVERY,
				},
				ctx,
			);
			if (!freight.ok) return freight;
			if (
				freight.value.freightId !== normalized.freightId ||
				!(await approved())
			)
				return denied();
			return await cd.releases.record(
				{
					release,
					bindings: [
						create(ReleaseBindingRecordSchema, {
							key,
							freightId: normalized.freightId,
							evidenceRefs: assurance.map((item) => item.evidenceDigest),
						}),
					],
					selection: { kind: "manifest", ref: reference },
				},
				ctx,
			);
		} catch {
			return missing();
		}
	};
	async function readExternal(
		reference: Digest,
		key: string,
		ctx: CdContext,
	): Promise<Outcome<SourceResolutionResult>> {
		if (ctx.tenant !== tenant || !tenant || ctx.signal?.aborted)
			return denied();
		try {
			const request = await options.select(reference, key, ctx);
			if (!request) return denied();
			const bound = resolution();
			const { artifacts } = bound;
			const signal = ctx.signal ?? new AbortController().signal;
			signal.throwIfAborted();
			switch (request.kind) {
				case "https":
					if (!httpIndexResolution) return denied();
					return await resolveHttpsSelection(
						createHttpIndexDriver({
							...client,
							httpIndexResolution: {
								...httpIndexResolution,
								...(request.privateOrigins && {
									privateOrigins: request.privateOrigins,
								}),
							},
						}),
						request.selection,
						ctx,
						bound,
					);
				case "oci": {
					const driver = request.access
						? createOciDriver({ ...request.access, registrySources })
						: oci;
					const result = await driver.resolve(
						request.input,
						request.selection,
						{ ...bound, publisher: { policy, provenance } },
						ctx,
					);
					return result.ok ? { ok: true, value: result.value.content } : result;
				}
				case "git": {
					const result = await resolveGit(request, ctx);
					if (!result.ok) return result;
					if (request.releaseId !== result.value.releaseId) return mismatch();
					const content = result.value.external.get(key);
					if (!content)
						return refuse(
							"SOURCE_UNSUPPORTED",
							"Use an approved Git declaration that references completed release bytes.",
						);
					return { ok: true, value: content };
				}
				case "npm": {
					const { subscription, source, version, digest } = request;
					const range = parseSemverRange(subscription.semverRange);
					if (
						subscription.ecosystem !== "npm" ||
						subscription.selection !== SelectionStrategy.SEMVER ||
						!parseSemver(version) ||
						!range.ok ||
						!range.value.test(version)
					)
						return denied();
					const driver = request.access
						? registries(request.access).createPackageDriver(request.access)
						: npm;
					const found = await driver.discover(
						{
							source,
							subscription: {
								...subscription,
								semverRange: version,
								discoveryLimit: 1,
							},
							signal,
						},
						ctx,
					);
					if (!found.ok) return found;
					const item = found.value.artifacts.find(
						(a) => a.version === version,
					)?.artifact;
					if (!item) return missing();
					if (item.ecosystem !== "npm" || item.digest !== digest)
						return mismatch();
					const bytes = await artifacts.get(digest);
					if (!bytes) return missing();
					return {
						ok: true,
						value: {
							artifact: { ...item, sizeBytes: BigInt(bytes.byteLength) },
							origin: reference,
							evidence: [],
						},
					};
				}
				case "s3": {
					const reader = createS3SourceReader(request.location, {
						...request.access,
						credentials,
						now: ctx.now,
					});
					const object = await reader.read(request.selection, signal);
					signal.throwIfAborted();
					const artifact = await artifacts.put(
						object.bytes,
						{
							name: key,
							kind: ArtifactKind.PACKAGE,
							mediaType: object.mediaType,
						},
						ctx,
					);
					if (artifact.digest !== object.digest) return mismatch();
					return {
						ok: true,
						value: { artifact, origin: reference, evidence: [] },
					};
				}
				case "github": {
					const { pin, binding } = request;
					const { size } = pin.asset;
					if (
						!Number.isSafeInteger(size) ||
						size <= 0 ||
						size > 256 * 1024 * 1024
					)
						return refuse(
							"LIMIT_EXCEEDED",
							"GitHub release asset exceeds the application size limit.",
						);
					const bytes = new Uint8Array(size);
					let offset = 0;
					const staging = new WritableStream<Uint8Array>({
						write(chunk) {
							bytes.set(chunk, offset);
							offset += chunk.byteLength;
						},
					});
					const verified = await createGithubReleaseSource(binding).stream(
						pin,
						staging,
						signal,
					);
					signal.throwIfAborted();
					if (offset !== size || sha256Digest(bytes) !== verified.digest)
						return mismatch();
					const artifact = await artifacts.put(
						bytes,
						{
							name: key,
							kind: ArtifactKind.PACKAGE,
							mediaType: "application/octet-stream",
						},
						ctx,
					);
					if (artifact.digest !== verified.digest) return mismatch();
					const evidence =
						verified.evidenceRef && parseDigest(verified.evidenceRef);
					return {
						ok: true,
						value: {
							artifact,
							origin: reference,
							evidence: evidence ? [evidence] : [],
						},
					};
				}
			}
		} catch (error) {
			if (isArtifactStoreError(error))
				return { ok: false, reasons: [error.toReason()] };
			if (error instanceof GithubReleaseAssetError)
				return refuse(error.code, "GitHub release asset unavailable.");
			return missing();
		}
	}
	const factories: Pick<
		CdFactories,
		"createSubscriptionDrivers" | "createFreightSources"
	> = {
		createSubscriptionDrivers: (deps) =>
			createSubscriptionDrivers(
				httpIndexResolution ? { ...deps, httpIndexResolution } : deps,
			),
		createFreightSources(deps) {
			const withResolution = { ...deps, resolution: resolution() };
			return sourceAdapterFactories.createFreightSources(withResolution);
		},
	};
	return {
		adoptDirectory,
		factories,
		adapters: {
			registrySources,
			releaseIntake: {
				policy,
				...(ciPipelineId ? { ciPipelineId } : undefined),
				readArchive,
				readExternal,
			},
			verifyReleaseSelection: options.verifyReleaseSelection,
		},
	};
}

function validFreightId(id: string): id is FreightId {
	return Boolean(parseDigest(id));
}

export type StagedApplication = Readonly<{
	member: ReleaseMemberRecord;
	binding: ReleaseBindingRecord;
	application: ApplicationBundle;
}>;

export async function stageReleaseApplication(
	runtime: Readonly<{
		cd: ComposedContinuousDelivery;
		ctx: CdContext;
		releaseRetention?: Retention;
	}>,
	releaseId: string,
	memberKey: string,
): Promise<Outcome<StagedApplication & { retention: ReleaseRetention }>> {
	const { cd, ctx, releaseRetention } = runtime;
	if (
		!releaseRetention ||
		ctx.tenant !== cd.scope.base.tenant ||
		ctx.signal?.aborted
	)
		return denied();
	try {
		const view = await cd.releases.get(releaseId, ctx);
		const member = view?.release?.members.find(
			(item) => item.key === memberKey,
		);
		const binding = view?.bindings.find((item) => item.key === memberKey);
		if (
			!view?.release ||
			!member ||
			!binding ||
			member.subject.case !== "content" ||
			identity(view.release) !== releaseId ||
			view.withdrawal
		)
			return denied();
		const subject = parseDigest(member.subject.value);
		if (!subject) return mismatch();
		if (!validFreightId(binding.freightId)) return mismatch();
		const { manifest } = (await cd.freight.get(binding.freightId)) ?? {};
		if (
			!manifest?.declarationHash ||
			!(await cd.artifacts.has(APPLICATION_DECLARATION_HASH))
		)
			return refuse(
				"DECLARATION_REQUIRED",
				"The selected application declaration is unavailable.",
			);
		const { freightId } = freightIdentity(manifest);
		if (
			freightId !== binding.freightId ||
			manifest.declarationHash !== APPLICATION_DECLARATION_HASH
		)
			return mismatch();
		if (!(await cd.freight.isUsable(freightId)))
			return refuse(
				"RECOVERY_UNAVAILABLE",
				"The selected release is no longer eligible.",
			);
		const receipt = await releaseRetention.receipt(releaseId, memberKey, ctx);
		if (!receipt || receipt.source.artifact.digest !== subject) return denied();
		const treeDigest = sha256Digest(
			canonicalFileIndex(
				manifest.artifacts
					.filter((ref) => ref.name.startsWith("files/"))
					.map((ref) => ({
						path: ref.name.slice(6),
						size: Number(ref.sizeBytes),
						sha256: ref.digest,
					})),
			),
		);
		const isArchive =
			subject !== treeDigest &&
			!manifest.artifacts.some((a) => a.digest === subject);
		const request: ReleaseRetentionRequest = {
			...receipt,
			normalized: {
				manifest,
				freightId,
				releaseId: identity(view.release),
				treeDigest,
				...(isArchive ? { archiveDigest: subject } : undefined),
			},
		};
		const deps = {
			...releaseRetention,
			...cd.scope.base,
			artifacts: cd.artifacts,
			freight: cd.freight,
		};
		const checked = await verifyReleaseRetention(deps, request, ctx);
		if (!checked.ok) return checked;
		if (checked.value.mode === "reference") {
			const current = await releaseRetention
				.revalidate?.(structuredClone(request), ctx)
				.catch(() => undefined);
			if (!current?.ok)
				return refuse(
					"RECOVERY_UNAVAILABLE",
					"The original release is not accessible.",
				);
			const expected = receipt.source;
			const evidence = [...current.value.evidence].sort();
			if (
				current.value.origin !== expected.origin ||
				current.value.artifact.digest !== subject ||
				current.value.evidence.length !== expected.evidence.length ||
				[...expected.evidence]
					.sort()
					.some((digest, i) => digest !== evidence[i])
			)
				return mismatch();
			const refreshed = await verifyReleaseRetention(deps, request, ctx);
			if (!refreshed.ok) return refreshed;
			if (
				refreshed.value.mode !== "reference" ||
				refreshed.value.retention?.proof !== checked.value.retention?.proof
			)
				return denied();
		}
		const application = await readApplication(manifest, cd.artifacts);
		if (fileIndexDigest(application.files) !== treeDigest) return mismatch();
		if (!(await cd.releases.isEligible(releaseId, ctx)) || ctx.signal?.aborted)
			return denied();
		return {
			ok: true,
			value: { member, binding, application, retention: checked.value },
		};
	} catch (error) {
		if (isArtifactStoreError(error))
			return { ok: false, reasons: [error.toReason()] };
		return mismatch();
	}
}
