import type { CredentialResolver } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { AWS_LAMBDA_PRODUCT_ID, awsResolverRegistry } from "@hobo/cloud-aws";
import {
	CLOUDFLARE_WORKERS_PRODUCT_ID,
	cloudflareResolverRegistry,
} from "@hobo/cloud-cloudflare";
import {
	NETLIFY_STATIC_DEPLOY_PRODUCT_ID,
	netlifyResolverRegistry,
} from "@hobo/cloud-netlify";
import {
	VERCEL_STATIC_DEPLOY_PRODUCT_ID,
	vercelResolverRegistry,
} from "@hobo/cloud-vercel";
import type {
	HttpTransport,
	JsonObject,
	ResolveRequest,
	ResourceMutationJournal,
	ResourceResolver,
} from "@hobo-labs/core";
import { z } from "zod";
import type { MachineRelease } from "./cd-machine.js";

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/u);
const common = {
	credentialRef: z.string().regex(/^owner:\/\/[a-zA-Z0-9_-]+$/u),
	name: identifier,
};
export const hostedTarget = z.discriminatedUnion("type", [
	z.strictObject({
		...common,
		type: z.literal("netlify"),
		accountId: identifier,
		accountSlug: identifier,
		siteId: identifier,
	}),
	z.strictObject({
		...common,
		type: z.literal("vercel"),
		teamId: identifier,
		projectId: identifier,
	}),
	z.strictObject({
		...common,
		type: z.literal("cloudflare"),
		accountId: identifier,
		compatibilityDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
		workersDev: z.boolean(),
	}),
	z.strictObject({
		...common,
		type: z.literal("aws-lambda"),
		region: z.string().regex(/^[a-z0-9-]+-\d+$/u),
		executionRoleArn: z
			.string()
			.regex(/^arn:aws:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]+$/u),
		memoryMb: z.number().int().min(128).max(10240),
		timeoutSeconds: z.number().int().min(1).max(900),
		reservedConcurrency: z.number().int().positive().max(1000000),
		architecture: z.enum(["arm64", "x86_64"]),
	}),
]);

type Hosting = Readonly<{
	camp: string;
	environment: string;
	http: HttpTransport;
	credentials: CredentialResolver;
	mutationJournal: ResourceMutationJournal;
}>;
function text(bytes: Uint8Array) {
	const value = new TextDecoder("utf-8", {
		fatal: true,
		ignoreBOM: true,
	}).decode(bytes);
	if (value.includes("\0"))
		throw new Error("Only text modules and static files are supported.");
	return value;
}

export async function publishHosted(
	target: z.infer<typeof hostedTarget>,
	release: MachineRelease,
	host: Hosting,
) {
	const { app, write, signal, freight } = release;
	const { kind, arch, platform } = app.spec;
	if (host.environment !== "candidate")
		throw new Error("Hosted application delivery requires a candidate Camp.");
	signal.throwIfAborted();
	const credentialRef = `hobo-secret://${target.type}/application`;
	const credentials = async (ref: string) => {
		if (ref !== credentialRef) throw new Error("Unbound credential.");
		return host.credentials.resolve(
			target.credentialRef,
			`cd-realize:${host.camp}`,
		);
	};
	const resolveCredential = async (ref: string) => {
		const { token } = await credentials(ref);
		if (!token) throw new Error("Missing scoped credential.");
		return token;
	};
	const transport: HttpTransport = async (request) => {
		signal.throwIfAborted();
		if (!write && request.method !== "GET" && request.method !== "HEAD")
			throw new Error("Observation cannot mutate a hosted resource.");
		return host.http(request);
	};
	async function deliver(
		resolver: ResourceResolver | undefined,
		desired: JsonObject,
		expected: string,
		slot: "web" | "service",
		name = target.name,
	) {
		if (!resolver?.read)
			throw new Error("Provider cannot verify this application.");
		const request: ResolveRequest = {
			credentialRef,
			ref: { productId: resolver.productId, slot, logicalId: name },
			desired,
		};
		if (write && target.type === "cloudflare") {
			const prior = await resolver.read(request, transport);
			if (prior && prior.outputs.artifactDigest !== expected)
				throw new Error("An existing Worker has different content.");
		}
		const result = write
			? await resolver.reconcile(request, transport)
			: await resolver.read(request, transport);
		if (!result) return false;
		const observed = write
			? await resolver.read(
					{
						...request,
						ref: { ...request.ref, physicalId: result.physicalId },
					},
					transport,
				)
			: result;
		if (observed?.outputs.lifecycleStatus === "failed")
			throw new Error("Provider rejected the release.");
		if (!observed?.outputs.ready) return false;
		if (
			observed.physicalId !== result.physicalId ||
			observed.outputs.artifactDigest !== expected
		)
			throw new Error("Observed artifact differs from the release.");
		return true;
	}
	const name = `${target.name}-${freight.slice(7, 23)}`;
	if (target.type === "aws-lambda") {
		const image = text(app.entry).trim();
		const pinned =
			/^(\d{12})\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com\/[a-z0-9._/-]+@(sha256:[a-f0-9]{64})$/u.exec(
				image,
			);
		if (
			kind !== "oci" ||
			!pinned?.[3] ||
			pinned[2] !== target.region ||
			pinned[1] !== target.executionRoleArn.split(":")[4] ||
			(arch !== "universal" &&
				(arch === "x64" ? "x86_64" : arch) !== target.architecture) ||
			!["portable", "linux"].includes(platform) ||
			name.length > 64
		)
			throw new Error("Lambda needs a matching ECR image pinned by digest.");
		const resolver = awsResolverRegistry({
			region: target.region,
			nowMs: Date.now(),
			resolveCredential: async (ref) => {
				const { accessKeyId, secretAccessKey, sessionToken } =
					await credentials(ref);
				if (!accessKeyId || !secretAccessKey)
					throw new Error("AWS credentials unavailable.");
				return sessionToken
					? { accessKeyId, secretAccessKey, sessionToken }
					: { accessKeyId, secretAccessKey };
			},
		}).get(AWS_LAMBDA_PRODUCT_ID);
		return deliver(
			resolver,
			{
				image,
				executionRoleArn: target.executionRoleArn,
				memoryMb: target.memoryMb,
				timeoutSeconds: target.timeoutSeconds,
				reservedConcurrency: target.reservedConcurrency,
				architecture: target.architecture,
				ownershipRef: sha256Digest(Buffer.from(release.owner)),
				artifactDigest: pinned[3],
			},
			pinned[3],
			"service",
			name,
		);
	}
	if (platform !== "portable" || arch !== "universal")
		throw new Error("Hosted files must be portable.");
	if (target.type === "cloudflare") {
		if (kind !== "worker" || name.length > 63 || app.entry.byteLength > 1048576)
			throw new Error("Expected one Worker module.");
		const resolver = cloudflareResolverRegistry({
			accountId: target.accountId,
			resolveCredential,
		}).get(CLOUDFLARE_WORKERS_PRODUCT_ID);
		return deliver(
			resolver,
			{
				script: text(app.entry),
				compatibilityDate: target.compatibilityDate,
				workersDev: target.workersDev,
			},
			sha256Digest(app.entry),
			"service",
			name,
		);
	}
	if (kind !== "static") throw new Error("Expected a static site.");
	let remaining = 1048576;
	const files = Object.fromEntries(
		[...app.files].map(([path, data]) => {
			remaining -= data.length;
			if (remaining < 0)
				throw new Error("Static release exceeds the readback limit.");
			return [`/${path}`, text(data)];
		}),
	);
	const expected = sha256Digest(Buffer.from(JSON.stringify(files)));
	const options = {
		resolveCredential,
		mutationJournal: host.mutationJournal,
		artifactTransport: transport,
	};
	if (target.type === "netlify") {
		const resolver = netlifyResolverRegistry({
			...options,
			accountId: target.accountId,
			accountSlug: target.accountSlug,
		}).get(NETLIFY_STATIC_DEPLOY_PRODUCT_ID);
		return deliver(
			resolver,
			{ siteId: target.siteId, files, operationId: freight },
			expected,
			"web",
		);
	}
	const resolver = vercelResolverRegistry({
		...options,
		teamId: target.teamId,
	}).get(VERCEL_STATIC_DEPLOY_PRODUCT_ID);
	return deliver(
		resolver,
		{
			name: target.name,
			projectId: target.projectId,
			files,
			operationId: freight,
		},
		expected,
		"web",
	);
}
