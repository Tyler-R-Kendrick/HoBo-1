import { sha256Digest } from "@hobo/cd-core/artifacts";
import {
	type CapabilitySlot,
	type HttpTransport,
	type JsonObject,
	type JsonValue,
	parseResolveOutcome,
	parseResolveRequest,
	type ResolveRequest,
	type ResourceResolver,
} from "@hobo/core";
import { cloneAsJson, isJsonObject, isJsonString } from "@hobo/core/json";
import { yardBindingRowKey } from "@hobo/manifest-bindings";
import {
	isProviderYard,
	type ProviderYard,
	providerKey,
	slotOf,
	type YardBinding,
} from "@hobo/yards";
import { verifyYardRelease } from "./artifact.js";
import { nativeWorkload, type PrebuiltRegistry } from "./catalog.js";
import type { YardDelivery, YardOperation, YardRelease } from "./contract.js";
import { resolveAwsCredential } from "./credential.js";
import {
	NATIVE_ROUTE_PROBE,
	nativeDestination,
	nativeProjectionDigest,
} from "./destination.js";
import { deploymentReadback, projectDeployment } from "./kubernetes.js";

type NativeArtifact = Pick<
	YardRelease,
	"app" | "freight" | "artifactDigest" | "owner"
> & { readonly logicalId: string; readonly image: YardRelease["image"] };

type NativeProjection = Readonly<{
	kinds: YardDelivery["kinds"];
	slot?: CapabilitySlot;
	logicalId: string;
	desired: (artifact: NativeArtifact) => JsonObject;
}>;

export type NativeYardOptions = Readonly<{
	credentialRef: `owner://${string}`;
	registry: PrebuiltRegistry;
	prebuilt?: (binding: YardBinding) => NativeProjection | undefined;
}>;

const buildDirective =
	/^(?:(?:pre|post)?build(?:commands?|context|config|spec|packs?|script|step|source)?|dockerfile(?:path|contents?)?|installcommand|git(?:source|repo|repository|url|hub|lab)?|source(?:branch|code|dir|directory|repo|repository|url)?)$/iu;

function refuseBuilds(value: JsonValue): void {
	if (Array.isArray(value)) {
		for (const entry of value) refuseBuilds(entry);
		return;
	}
	if (!isJsonObject(value)) return;
	for (const [key, entry] of Object.entries(value)) {
		if (buildDirective.test(key.replace(/[-_]/gu, "")))
			throw new Error("Native Yard delivery refuses source builds.");
		refuseBuilds(entry);
	}
}

function nativeProjection(binding: YardBinding): NativeProjection | undefined {
	const parameters = binding.properties.prebuilt;
	if (parameters === undefined) return undefined;
	if (
		!isJsonObject(parameters) ||
		!isJsonString(parameters.name) ||
		!parameters.name
	)
		throw new Error("A prebuilt binding needs its native resource name.");
	if (
		["script", "image", "artifactDigest", "ownershipRef"].some((key) =>
			Object.hasOwn(parameters, key),
		)
	)
		throw new Error(
			"Only the approved release can set native artifact identity.",
		);
	const desired: JsonObject = parameters;
	refuseBuilds(desired);
	if (binding.productId && nativeWorkload(binding.productId) === "worker")
		return {
			kinds: ["worker"],
			slot: "service",
			logicalId: parameters.name,
			desired: ({ app, logicalId }) => ({
				...desired,
				name: logicalId,
				script: new TextDecoder("utf-8", {
					fatal: true,
					ignoreBOM: true,
				}).decode(app.entry),
			}),
		};
	return {
		kinds: ["oci"],
		logicalId: parameters.name,
		desired: ({ image, artifactDigest, owner, logicalId }) => {
			if (!image)
				throw new Error(
					"Native delivery requires the approved image pinned by digest.",
				);
			return {
				...desired,
				name: logicalId,
				image,
				artifactDigest,
				ownershipRef: owner,
			};
		},
	};
}

function nativeResolver(
	yard: ProviderYard,
	productId: string,
	options: NativeYardOptions,
	release?: YardRelease,
) {
	async function resolveFields(ref: string) {
		if (ref !== options.credentialRef)
			throw new Error("Unbound native Yard credential.");
		if (!release)
			return {
				token: NATIVE_ROUTE_PROBE,
				accessKeyId: NATIVE_ROUTE_PROBE,
				secretAccessKey: NATIVE_ROUTE_PROBE,
			};
		release.signal.throwIfAborted();
		const scope = `cd-realize:${release.camp}`;
		const fields = await release.credentials.resolve(ref, scope);
		if (nativeWorkload(productId) === "lambda" && fields.token)
			return resolveAwsCredential({ resolve: async () => fields }, ref, scope);
		return fields;
	}
	const registry = options.registry(async (ref) => {
		const { token } = await resolveFields(ref);
		if (!token) throw new Error("Missing scoped native credential.");
		return token;
	}, resolveFields);
	const resolver = registry.get(productId);
	if (
		!(resolver?.read instanceof Function) ||
		!(resolver.reconcile instanceof Function) ||
		resolver.productId !== productId ||
		providerKey(resolver.providerId) !== providerKey(yard.providerId)
	)
		return undefined;
	return {
		read: resolver.read.bind(resolver),
		reconcile: resolver.reconcile.bind(resolver),
	};
}

function nativeOperation(
	release: YardRelease,
	resolver: Required<Pick<ResourceResolver, "read" | "reconcile">>,
	request: ResolveRequest,
): YardOperation {
	const destination = nativeDestination(request, release.projectionDigest);
	const deployment =
		nativeWorkload(request.ref.productId) === "deployment"
			? deploymentReadback(request, release.http, release.signal)
			: undefined;
	const transport =
		(readOnly: boolean): HttpTransport =>
		async (call) => {
			release.signal.throwIfAborted();
			if (readOnly && call.method !== "GET" && call.method !== "HEAD")
				throw new Error("Native observation cannot mutate a resource.");
			destination.authorize(call, readOnly);
			return (deployment?.transport ?? release.http)(call);
		};
	let physicalId: string | undefined;
	async function observe() {
		release.signal.throwIfAborted();
		destination.beginRead();
		const raw = await resolver.read(
			physicalId
				? { ...request, ref: { ...request.ref, physicalId } }
				: request,
			transport(true),
		);
		destination.confirmRead();
		if (raw === undefined) return undefined;
		const result = parseResolveOutcome(cloneAsJson(raw));
		const { artifactDigest, ready, lifecycleStatus } = result.outputs;
		if (
			(physicalId && physicalId !== result.physicalId) ||
			result.action === "delete" ||
			lifecycleStatus === "failed" ||
			artifactDigest !== release.artifactDigest
		)
			throw new Error(
				"Native readback failed to verify the released artifact.",
			);
		return {
			physicalId: result.physicalId,
			artifactDigest,
			ready:
				ready === true &&
				(lifecycleStatus === undefined || lifecycleStatus === "ready") &&
				(!deployment || (await deployment.ready())),
		};
	}
	return {
		async apply() {
			const prior = await observe();
			if (prior) {
				physicalId = prior.physicalId;
				return physicalId;
			}
			release.signal.throwIfAborted();
			const result = parseResolveOutcome(
				cloneAsJson(await resolver.reconcile(request, transport(false))),
			);
			if (
				result.action === "delete" ||
				result.outputs.lifecycleStatus === "failed"
			)
				throw new Error("Native resolver rejected deployment.");
			physicalId = result.physicalId;
			return physicalId;
		},
		observe,
	};
}

export function nativeYardDeliveries(
	yard: ProviderYard,
	configuration: NativeYardOptions,
): readonly YardDelivery[] {
	const options = Object.freeze({ ...configuration });
	if (!isProviderYard(yard))
		throw new Error("Native delivery requires a deployable Yard.");
	if (
		!/^owner:\/\/[A-Za-z_][A-Za-z0-9_.-]{0,127}$/u.test(options.credentialRef)
	)
		throw new Error("Native credentials must reference the owner's store.");
	const deliveries: YardDelivery[] = [];
	for (const binding of yard.bindings) {
		const { productId } = binding;
		if (!productId) continue;
		const projection = (options.prebuilt ?? nativeProjection)(binding);
		if (!projection || !nativeResolver(yard, productId, options)) continue;
		const slot =
			slotOf(yard, binding.profile) ??
			projection.slot ??
			(binding.profile.startsWith("runtime.") ? "service" : undefined);
		if (!slot) continue;
		if (deliveries.some((delivery) => delivery.productId === productId))
			throw new Error("Ambiguous prebuilt product in the native Yard.");
		const kinds = Object.freeze([...projection.kinds]);
		const project = ({
			app,
			image,
			freight,
			owner,
			artifactDigest,
		}: Parameters<NonNullable<YardDelivery["projectionDigest"]>>[0]) => {
			const workload = nativeWorkload(productId);
			const revision = app.resource
				? sha256Digest(Buffer.from(JSON.stringify([owner, freight])))
				: freight;
			const logicalId =
				workload === "deployment"
					? projection.logicalId
					: `${projection.logicalId}-${revision.slice(7, 23)}`;
			const desired = projection.desired({
				app,
				freight,
				artifactDigest,
				owner,
				logicalId,
				image,
			});
			refuseBuilds(desired);
			if (
				(desired.image !== undefined && desired.image !== image) ||
				(desired.artifactDigest !== undefined &&
					desired.artifactDigest !== artifactDigest) ||
				(desired.ownershipRef !== undefined && desired.ownershipRef !== owner)
			)
				throw new Error(
					"Native resolver input conflicts with the approved release.",
				);
			if (workload === "lambda") {
				const { platform, arch, kind } = app.spec;
				if (
					kind !== "oci" ||
					!image ||
					desired.image !== image ||
					!isJsonString(desired.executionRoleArn) ||
					image.split(".")[0] !== desired.executionRoleArn.split(":")[4] ||
					!["portable", "linux"].includes(platform) ||
					(arch !== "universal" &&
						(arch === "x64" ? "x86_64" : arch) !== desired.architecture) ||
					desired.ownershipRef !== owner ||
					desired.artifactDigest !== artifactDigest
				)
					throw new Error(
						"Lambda needs a matching ECR image, architecture and ownership.",
					);
			}
			if (
				workload === "worker" &&
				(app.spec.kind !== "worker" ||
					app.spec.platform !== "portable" ||
					app.spec.arch !== "universal" ||
					app.files.size !== 1 ||
					app.entry.length > 1048576 ||
					!isJsonString(desired.script) ||
					desired.script.includes("\0") ||
					sha256Digest(Buffer.from(desired.script)) !== artifactDigest)
			)
				throw new Error("Worker needs the approved prebuilt module.");
			if (workload === "deployment") {
				if (!image)
					throw new Error(
						"A Kubernetes Deployment requires an approved image.",
					);
				const candidate = projectDeployment(
					{ ...desired, image },
					image,
					owner,
					freight,
					!!options.prebuilt,
				);
				return parseResolveRequest({
					credentialRef: options.credentialRef,
					ref: { logicalId: candidate.name, productId, slot },
					desired: candidate,
				});
			}
			return parseResolveRequest({
				credentialRef: options.credentialRef,
				ref: { logicalId, productId, slot },
				desired,
			});
		};
		deliveries.push({
			mode: "prebuilt",
			bindingKey: yardBindingRowKey(binding),
			projectionDigest(input) {
				const resolver = nativeResolver(yard, productId, options);
				if (!resolver)
					throw new Error("Native resolver no longer supports readback.");
				return nativeProjectionDigest(project(input), resolver.read);
			},
			yard,
			productId,
			kinds,
			prepare(release) {
				verifyYardRelease(release, yard, productId, kinds);
				const request = project(release);
				const resolver = nativeResolver(yard, productId, options, release);
				if (!resolver)
					throw new Error("Native resolver no longer supports readback.");
				return nativeOperation(release, resolver, request);
			},
		});
	}
	return Object.freeze(deliveries);
}
