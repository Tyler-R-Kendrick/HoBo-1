import type {
	CdContext,
	CredentialResolver,
	Digest,
	FeedRequest,
	FeedResponse,
} from "@hobo/cd-core";
import { digestHex, parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import { verifyWebhookSignature } from "@hobo/cd-core/boundary";
import {
	createReleasePreviews,
	type PreviewHead,
	type PreviewLease,
	type PreviewObservation,
	type PreviewReview,
	planIdentity,
	previewConfigDigest,
	type ReleasePreviewHost,
} from "@hobo/cd-core/promotion";
import type { OperationRef } from "@hobo/cd-core/reconcile";
import { parseOwnerCredentialLocator } from "@hobo/secrets-locators/owner-credentials";
import type { DurableEventStore } from "@hobo-labs/core";
import type { StagedApplication } from "./cd-release-sources.js";
import { isJsonObject } from "./json.js";

type Pull = Readonly<{
	head: PreviewHead;
	branch: string;
	fork: boolean;
	open: boolean;
}>;
export type PreviewAuthority = Pick<
	ReleasePreviewHost,
	"dispatch" | "controller" | "holds" | "review"
> &
	Readonly<{
		signingRef: string;
		delivery(
			body: string,
			ctx: CdContext,
		): Promise<
			| Readonly<{
					pull: Pull;
					action: "opened" | "synchronize" | "reopened" | "closed";
			  }>
			| undefined
		>;
		current(
			repository: string,
			pr: number,
			ctx: CdContext,
		): Promise<Pull | undefined>;
		readAdopted(
			lease: PreviewLease,
			ctx: CdContext,
		): Promise<PreviewObservation>;
		readable(
			lease: PreviewLease,
			request: FeedRequest,
			ctx: CdContext,
		): Promise<boolean>;
		probe(
			lease: PreviewLease,
			origin: string,
			ctx: CdContext,
		): Promise<"healthy" | "failed" | "unknown">;
	}>;
type Dependencies = Readonly<{
	tenant: string;
	now: () => number;
	store: DurableEventStore;
	credentials: CredentialResolver;
	eligible(id: Digest, ctx: CdContext): Promise<boolean>;
	stage(
		lease: PreviewLease,
		ctx: CdContext,
	): Promise<StagedApplication | undefined>;
}>;
const noStore = {
	"cache-control": "private, no-store",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
};
const response = (status: number) => ({
	status,
	headers: noStore,
	body: new Uint8Array(),
});
const hash = (s: string) => sha256Digest(Buffer.from(s));
const previewId = (lease: PreviewLease) =>
	hash(
		JSON.stringify([
			"hobo.private-preview.v1",
			lease.id,
			lease.releaseId,
			lease.configDigest,
			lease.targetId,
		]),
	);
const address = (lease: PreviewLease, review: PreviewReview) =>
	`https://pv-${digestHex(lease.id).slice(0, 48)}.${review.settings.domain}`;
function denied(): never {
	throw new Error("The approved private preview is unavailable.");
}
function same(a: PreviewHead, b: PreviewHead) {
	return (
		a.repository === b.repository &&
		a.pr === b.pr &&
		a.revision === b.revision &&
		a.sourceCampId === b.sourceCampId &&
		a.cycle === b.cycle
	);
}
function scope(lease: PreviewLease): PreviewHead {
	const { repository, pr, revision, sourceCampId, cycle } = lease;
	return {
		repository,
		pr,
		revision,
		sourceCampId,
		...(cycle === undefined ? undefined : { cycle }),
	};
}
const media = new Map([
	["html", "text/html; charset=utf-8"],
	["js", "text/javascript"],
	["mjs", "text/javascript"],
	["css", "text/css"],
	["json", "application/json"],
	["png", "image/png"],
	["jpg", "image/jpeg"],
	["jpeg", "image/jpeg"],
	["svg", "image/svg+xml"],
	["webp", "image/webp"],
	["woff2", "font/woff2"],
	["ico", "image/x-icon"],
]);

export type RepositoryPreviews = Readonly<{
	host: ReleasePreviewHost;
	handle: (request: FeedRequest, ctx: CdContext) => Promise<FeedResponse>;
	sweep: ReturnType<typeof createReleasePreviews>["sweep"];
}>;

export function createRepositoryPreviews(
	d: Dependencies,
	a: PreviewAuthority,
): RepositoryPreviews {
	async function current(head: PreviewHead, ctx: CdContext) {
		if (ctx.tenant !== d.tenant || !d.tenant || ctx.signal?.aborted)
			return denied();
		const live = await a.current(head.repository, head.pr, ctx);
		if (
			!live ||
			!same(head, live.head) ||
			!/^[-A-Za-z0-9_./]{1,192}$/u.test(live.branch) ||
			live.branch.includes("..")
		)
			return denied();
		return live;
	}
	const review: ReleasePreviewHost["review"] = async (head, action, ctx) => {
		const approved = await a.review(head, action, ctx);
		if (!approved) return;
		const { plan, settings, stepId } = approved;
		const { planDigest, ...snapshot } = plan;
		const step = plan.assignments.find((row) => row.stepId === stepId);
		if (
			planIdentity(snapshot) !== planDigest ||
			!step ||
			step.target.environment !== "preview" ||
			step.target.app !== plan.app ||
			step.target.campId !== head.sourceCampId ||
			step.operation !== action ||
			plan.tenant !== d.tenant ||
			plan.tenant !== ctx.tenant ||
			ctx.now() >= plan.expiresAt ||
			step.configDigest !== previewConfigDigest(ctx.tenant, head, settings) ||
			plan.projectedMinor > plan.ceilingMinor ||
			settings.secrets.length
		)
			return;
		if (
			settings.existingId
				? step.assurance !== "provider-revision" ||
					settings.freightId !== undefined
				: step.target.provider !== "hobo" ||
					step.runtime !== "static" ||
					step.assurance !== "identical-bytes" ||
					!settings.freightId ||
					!parseDigest(settings.freightId)
		)
			return;
		if (action === "preview") {
			const live = await current(head, ctx);
			const id = parseDigest(plan.releaseId);
			if (
				!live.open ||
				live.fork !== approved.fork ||
				!id ||
				!(await d.eligible(id, ctx))
			)
				return;
		}
		return approved;
	};
	async function grant(lease: PreviewLease, ctx: CdContext) {
		if (ctx.now() >= lease.expiresAt) return denied();
		const reviewed = await review(scope(lease), "preview", ctx);
		const step = reviewed?.plan.assignments.find(
			(s) => s.stepId === reviewed.stepId,
		);
		if (
			!reviewed ||
			!step ||
			reviewed.plan.planDigest !== lease.planDigest ||
			reviewed.plan.releaseId !== lease.releaseId ||
			step.targetId !== lease.targetId ||
			step.configDigest !== lease.configDigest ||
			step.memberKey !== lease.memberKey ||
			!(await a.dispatch(
				{
					action: "execute",
					operation: "preview",
					plan: reviewed.plan,
					targetId: step.targetId,
					stepId: step.stepId,
					costMinor: step.costMinor,
				},
				ctx,
			))
		)
			return denied();
		return reviewed;
	}
	async function staged(lease: PreviewLease, ctx: CdContext) {
		if (lease.existingId) return denied();
		const item = await d.stage(lease, ctx);
		if (
			item?.application.spec.kind !== "static" ||
			item.member.key !== lease.memberKey ||
			item.member.type !== "static" ||
			item.binding.key !== lease.memberKey ||
			item.binding.freightId !== lease.freightId ||
			!item.application.files.has("index.html")
		)
			return denied();
		return item.application;
	}
	async function inventory(lease: PreviewLease) {
		const id = previewId(lease);
		const stream = `hosting-preview-${id}`;
		let seq = 0;
		for await (const e of d.store.read(stream)) {
			if (
				e.tenant !== d.tenant ||
				e.v !== 1 ||
				e.seq !== seq + 1 ||
				e.seq > 2 ||
				e.type !==
					(seq ? "hosting.PreviewRetired" : "hosting.PreviewAllocated") ||
				!isJsonObject(e.data) ||
				e.data.owner !== lease.id ||
				e.data.id !== id ||
				e.data.releaseId !== lease.releaseId ||
				e.data.revision !== lease.revision
			)
				return denied();
			seq = e.seq;
		}
		return { id, stream, seq };
	}
	async function change(
		lease: PreviewLease,
		ref: OperationRef,
		ctx: CdContext,
		retire: boolean,
	) {
		if (ctx.tenant !== d.tenant || lease.existingId || ctx.signal?.aborted)
			return denied();
		const { id, stream, seq } = await inventory(lease);
		if (
			retire
				? lease.state !== "closing" ||
					lease.owned.length !== 1 ||
					lease.owned[0] !== id
				: lease.state !== "opening" ||
					ref.operationId !== lease.createOperationId ||
					seq === 2
		)
			return denied();
		const type = retire ? "hosting.PreviewRetired" : "hosting.PreviewAllocated";
		const data = {
			id,
			releaseId: lease.releaseId,
			owner: lease.id,
			revision: lease.revision,
			operationId: ref.operationId,
		};
		if (seq === (retire ? 1 : 0)) {
			if (!retire) await grant(lease, ctx);
			ctx.signal?.throwIfAborted();
			await d.store.append(stream, [{ type, data }], {
				tenant: ctx.tenant,
				actor: ctx.principal,
				expectedSeq: seq,
				fenceToken: ref.fence,
			});
		}
		if ((await inventory(lease)).seq !== (retire ? 2 : 1)) return denied();
		return hash(JSON.stringify({ type, data }));
	}
	const host: ReleasePreviewHost = {
		...a,
		review,
		async allocateNoBuild(lease, _settings, url, ref, ctx) {
			if (address(lease, await grant(lease, ctx)) !== url) return denied();
			await staged(lease, ctx);
			return change(lease, ref, ctx, false);
		},
		retireOwned: (lease, ref, ctx) => change(lease, ref, ctx, true),
		async inspect(lease, ctx) {
			const closing = lease.state === "closing";
			if (lease.existingId) {
				if (!closing) await grant(lease, ctx);
				const report = await a.readAdopted(lease, ctx);
				if (
					!closing &&
					(report.status !== "ready" ||
						!report.resources.some((r) => r.id === lease.existingId))
				)
					return denied();
				return report;
			}
			const { id, seq } = await inventory(lease);
			const live = seq === 1;
			const base = {
				leaseId: lease.id,
				targetId: lease.targetId,
				releaseId: lease.releaseId,
				revision: lease.revision,
				configDigest: lease.configDigest,
				existingId: lease.existingId,
				evidenceDigest: hash(JSON.stringify([id, seq])),
				resources: live ? [{ id, owner: lease.id }] : [],
			};
			if (!live || closing)
				return { ...base, status: live ? "failed" : "absent" };
			const approved = await grant(lease, ctx);
			await staged(lease, ctx);
			return { ...base, status: "ready", url: address(lease, approved) };
		},
	};
	const previews = createReleasePreviews(d, host);
	async function handle(
		request: FeedRequest,
		ctx: CdContext,
	): Promise<FeedResponse> {
		try {
			if (!d.tenant || d.tenant !== ctx.tenant || ctx.signal?.aborted)
				return response(403);
			if (request.path === "/events" && request.method === "POST") {
				if (
					request.body.length > 65536 ||
					parseOwnerCredentialLocator(a.signingRef) !== a.signingRef
				)
					return response(403);
				const { secret } = await d.credentials.resolve(
					a.signingRef,
					"cd.webhook.verify",
				);
				if (!secret) return response(403);
				const body = new TextDecoder("utf-8", {
					fatal: true,
					ignoreBOM: true,
				}).decode(request.body);
				verifyWebhookSignature({
					secret,
					headers: request.headers,
					body,
					now: ctx.now,
				});
				const event = await a.delivery(body, ctx);
				if (!event) return response(403);
				const { pull, action } = event;
				const live = await current(pull.head, ctx);
				if (
					!["opened", "synchronize", "reopened", "closed"].includes(action) ||
					live.open !== pull.open ||
					live.open !== (action !== "closed") ||
					live.branch !== pull.branch ||
					live.fork !== pull.fork ||
					(action === "reopened" && !pull.head.cycle)
				)
					return response(409);
				const result = await (live.open ? previews.open : previews.close)(
					pull.head,
					ctx,
				);
				if (!result.ok) return response(409);
				const lease = result.value;
				const ready = lease.state === "ready";
				const visible =
					ready && lease.url && (await a.readable(lease, request, ctx));
				const health =
					visible && lease.url
						? await a.probe(lease, lease.url, ctx)
						: "unknown";
				if (visible) {
					await grant(lease, ctx);
					if (!(await a.readable(lease, request, ctx))) return response(403);
				}
				return {
					status: ready || lease.state === "closed" ? 200 : 202,
					headers: { ...noStore, "content-type": "application/json" },
					body: Buffer.from(
						JSON.stringify({
							state: lease.state,
							branch: live.branch,
							revision: lease.revision,
							leaseId: lease.id,
							releaseId: lease.releaseId,
							expiresAt: lease.expiresAt,
							receipt: lease.existingId || lease.owned[0],
							health:
								health === "healthy" || health === "failed"
									? health
									: "unknown",
							...(visible ? { url: lease.url } : undefined),
						}),
					),
				};
			}
			if (request.method !== "GET" && request.method !== "HEAD")
				return response(405);
			const host = request.headers.host;
			if (!host || !request.path.startsWith("/files/")) return response(404);
			const lease = (await previews.list()).find(
				(l) =>
					l.state === "ready" &&
					!l.existingId &&
					host.startsWith(`pv-${digestHex(l.id).slice(0, 48)}.`),
			);
			if (!lease || !(await a.readable(lease, request, ctx)))
				return response(404);
			if (address(lease, await grant(lease, ctx)) !== `https://${host}`)
				return response(404);
			const bundle = await staged(lease, ctx);
			const path = decodeURIComponent(request.path.slice(7)) || "index.html";
			const bytes = bundle.files.get(path);
			if (!bytes || !(await a.readable(lease, request, ctx)))
				return response(404);
			await grant(lease, ctx);
			if (
				!(await previews.list()).some(
					(p) => p.id === lease.id && p.state === "ready",
				) ||
				(await inventory(lease)).seq !== 1
			)
				return response(404);
			return {
				status: 200,
				headers: {
					...noStore,
					"content-type":
						media.get(path.split(".").at(-1) ?? "") ??
						"application/octet-stream",
					"content-length": String(bytes.byteLength),
					"content-security-policy":
						"sandbox allow-scripts; default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
				},
				body: request.method === "HEAD" ? new Uint8Array() : bytes.slice(),
			};
		} catch {
			return response(403);
		}
	}
	return { host, handle, sweep: previews.sweep };
}
