import { create } from "@bufbuild/protobuf";
import { createBoundedFetchTransport, type HttpTransport } from "@hobo/core";
import {
	ArtifactKind,
	ArtifactRefSchema,
	DiscoveredArtifactRecordSchema,
	ReasonRecordSchema,
	SubscriptionKind,
	SubscriptionRecordSchema,
} from "../../_generated/cd_pb.js";
import type {
	CdContext,
	CredentialResolver,
	Digest,
	Outcome,
	Refusal,
	SubscriptionDriver,
} from "../../ports.js";
import { credentialHeaders, retryAfter } from "../http.js";
import { isDigest } from "../json.js";
import { rateLimited, refuse, SOURCE_REASON } from "../reasons.js";
import {
	resolveSourceArtifact,
	type SourceResolutionBindings,
	type SourceResolutionPort,
	type SourceResolutionResult,
} from "../resolution.js";
import {
	approvedEndpoint,
	type HttpsSourceTransport,
	openHttps,
} from "./https-transport.js";
import type { SourceNetworkPolicy } from "./private-origins.js";

export interface HttpIndexResolution extends SourceNetworkPolicy {
	readonly approvedPaths: readonly string[];
	readonly transport?: HttpsSourceTransport;
	trustedDigest(
		input: Readonly<{
			source: string;
			subscription: string;
			version: string;
			url: string;
			signal: AbortSignal;
		}>,
		ctx: CdContext,
	): Promise<Digest | undefined>;
	signedUrl?(coordinate: string, ctx: CdContext): Promise<string>;
}

export interface HttpsSelection {
	readonly source: string;
	readonly name: string;
	readonly version: string;
	readonly url: string;
	readonly digest: Digest;
	readonly size: number;
	readonly mediaType: string;
	readonly kind?: ArtifactKind;
	readonly credentialRef?: string;
}

function denied() {
	return refuse(
		SOURCE_REASON.unauthorized,
		"HTTPS source is outside the approved scope",
		"Use a trusted digest and an approved HTTPS path",
	);
}
function mismatch(): Refusal {
	return {
		ok: false,
		reasons: [
			create(ReasonRecordSchema, {
				code: "INTEGRITY_MISMATCH",
				message: "Inconsistent HTTPS artifact",
				remediation: "Check the independent digest, type and byte length",
			}),
		],
	};
}

export function pinnedIndexTransport(
	policy: HttpIndexResolution,
	endpoint: URL,
	signal: AbortSignal,
): HttpTransport {
	return createBoundedFetchTransport({
		async fetchImpl(_url, init) {
			const headers = Object.fromEntries(new Headers(init?.headers));
			const bounded = init?.signal
				? AbortSignal.any([signal, init.signal])
				: signal;
			const response = await openHttps(
				endpoint,
				headers,
				bounded,
				policy.transport,
				policy,
			);
			return response ?? new Response(null, { status: 403 });
		},
	});
}

function transferRefusal(response: Response, now: number) {
	const { status } = response;
	if (status === 429 || (status === 503 && response.headers.has("retry-after")))
		return rateLimited(
			"HTTPS artifact",
			retryAfter(
				{ status, headers: Object.fromEntries(response.headers), body: "" },
				now,
			),
		);
	if (status === 404 || status === 408 || status === 304 || status >= 500)
		return refuse(
			SOURCE_REASON.unreachable,
			"HTTPS artifact unavailable",
			"Retry the same digest",
		);
	if (status === 206) return mismatch();
	return denied();
}

export function createHttpsResolution(
	policy: HttpIndexResolution,
	credentials?: CredentialResolver,
): SourceResolutionPort {
	const bases = [...policy.approvedPaths];
	return {
		async lookup({ source, artifact, subscription, signal }, ctx) {
			const ref = artifact.artifact;
			if (
				ref?.ecosystem !== "http" ||
				!approvedEndpoint(subscription.locator, bases, policy.privateOrigins) ||
				!approvedEndpoint(ref.coordinate, bases, policy.privateOrigins) ||
				!ref.mediaType ||
				!artifact.version ||
				artifact.version.length > 256
			)
				return denied();
			const approved = await policy.trustedDigest(
				{
					source,
					subscription: subscription.name,
					version: artifact.version,
					url: ref.coordinate,
					signal,
				},
				ctx,
			);
			if (!approved) return denied();
			if (approved !== ref.digest) return mismatch();
			return { ok: true, value: ref };
		},
		async stream({ artifact, subscription, signal }, ctx) {
			const ref = artifact.artifact;
			const endpoint =
				ref && approvedEndpoint(ref.coordinate, bases, policy.privateOrigins);
			const index = approvedEndpoint(
				subscription.locator,
				bases,
				policy.privateOrigins,
			);
			if (!endpoint || !index || !ref) return denied();
			const auth = await credentialHeaders(
				credentials,
				index.origin === endpoint.origin && !policy.signedUrl
					? subscription.credentialRef
					: "",
			);
			if (!auth.ok) return auth;
			if (policy.signedUrl) {
				const signed = await policy.signedUrl(endpoint.href, ctx);
				const issued = URL.parse(signed);
				if (
					!issued ||
					issued.origin !== endpoint.origin ||
					issued.pathname !== endpoint.pathname ||
					issued.username ||
					issued.password ||
					issued.hash
				)
					return denied();
				endpoint.search = issued.search;
			}
			const response = await openHttps(
				endpoint,
				{ ...auth.value, accept: ref.mediaType },
				signal,
				policy.transport,
				policy,
			);
			if (!response) return denied();
			const cancel = () => {
				void response.body?.cancel().catch(() => {});
			};
			if (response.status !== 200) {
				cancel();
				return transferRefusal(response, ctx.now());
			}
			const length = response.headers.get("content-length");
			const encoding = response.headers.get("content-encoding");
			const mediaType = response.headers
				.get("content-type")
				?.split(";")[0]
				?.trim()
				.toLowerCase();
			if (
				!response.body ||
				(length !== null && length !== String(ref.sizeBytes)) ||
				(encoding !== null && encoding.toLowerCase() !== "identity") ||
				response.headers.has("content-range") ||
				(mediaType && mediaType !== ref.mediaType.toLowerCase())
			) {
				cancel();
				return mismatch();
			}
			return {
				ok: true,
				value: { body: response.body, origin: endpoint.origin },
			};
		},
	};
}

export async function resolveHttpsSelection(
	driver: SubscriptionDriver,
	selection: HttpsSelection,
	ctx: CdContext,
	bound: SourceResolutionBindings,
): Promise<Outcome<SourceResolutionResult>> {
	if (
		driver.kind !== SubscriptionKind.HTTP_INDEX ||
		!isDigest(selection.digest) ||
		!Number.isSafeInteger(selection.size) ||
		selection.size < 0 ||
		!selection.mediaType
	)
		return denied();
	const source = selection.source;
	const subscription = create(SubscriptionRecordSchema, {
		kind: SubscriptionKind.HTTP_INDEX,
		name: source,
		locator: selection.url,
		credentialRef: selection.credentialRef ?? "",
	});
	const artifact = create(DiscoveredArtifactRecordSchema, {
		source,
		subscription: source,
		version: selection.version,
		discoveredAt: new Date(ctx.now()).toISOString(),
		artifact: create(ArtifactRefSchema, {
			name: selection.name,
			kind: selection.kind ?? ArtifactKind.STATIC_ASSETS,
			coordinate: selection.url,
			ecosystem: "http",
			digest: selection.digest,
			sizeBytes: BigInt(selection.size),
			mediaType: selection.mediaType,
		}),
	});
	return resolveSourceArtifact(
		driver,
		{
			source,
			subscription,
			artifact,
			signal: ctx.signal ?? new AbortController().signal,
		},
		ctx,
		bound,
	);
}
