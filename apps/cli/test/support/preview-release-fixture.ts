import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	type CampId,
	type CdContext,
	type ReconcilerId,
	ReleaseBindingRecordSchema,
	ReleaseMemberRecordSchema,
} from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { signWebhook } from "@hobo/cd-core/boundary";
import {
	type PreviewHead,
	planIdentity,
	previewConfigDigest,
	type ReviewedPlan,
} from "@hobo/cd-core/promotion";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import type { FenceToken } from "@hobo-labs/core";
import {
	createRepositoryPreviews,
	type PreviewAuthority,
} from "../../src/cd-preview-release.js";
import { parseJsonObject } from "../../src/json.js";

const digest = (s: string) => sha256Digest(Buffer.from(s));
const initial = Date.parse("2026-09-15T01:00:00Z");
const secret = "fixture-delivery-marker";
const existingId = digest("adopted");
const freightId = digest("immutable");
const entry = Buffer.from("private page");
const first: PreviewHead = {
	repository: "north/shop",
	pr: 7,
	revision: "a".repeat(40),
	sourceCampId: "west",
};
type Pull = Awaited<ReturnType<PreviewAuthority["current"]>>;
type Delivery = NonNullable<Awaited<ReturnType<PreviewAuthority["delivery"]>>>;
export async function previewFixture(adopt = false) {
	const dataDir = await mkdtemp(join(tmpdir(), "preview-"));
	const open = () =>
		createRuntimeLocalEventStore({
			dataDir,
			clock: createManualClock(new Date(initial).toISOString()),
		});
	let store = open();
	const state = {
		readable: true,
		now: initial,
		permitted: true,
		available: true,
		exists: true,
		foreign: false,
		badSecret: false,
		lose: "",
		staged: 0,
		unsafe: false,
		pull: { head: first, branch: "fix/preview", fork: false, open: true },
	};
	const ctx: CdContext = {
		tenant: "north",
		principal: { kind: "service", id: "review" },
		now: () => state.now,
	};
	const deliveries = new Map<string, Delivery>();
	function make() {
		const authority: PreviewAuthority = {
			signingRef: "owner://PREVIEW",
			async delivery(body) {
				return deliveries.get(body);
			},
			async current(): Promise<Pull> {
				return state.pull;
			},
			async readable() {
				return state.readable;
			},
			async probe() {
				return "healthy";
			},
			async controller(head) {
				return {
					campId: head.sourceCampId as CampId,
					reconcilerId: "previews" as ReconcilerId,
					holderId: "leader",
					fence: 1n as FenceToken,
					expiresAtMs: initial + 7200000,
				};
			},
			async dispatch() {
				return state.permitted;
			},
			async holds() {
				return true;
			},
			async review(head, operation) {
				const settings = {
					access: "private" as const,
					data: "synthetic" as const,
					domain: "internal.example.org",
					ttlMs: 60000,
					settingsDigest: digest("settings"),
					secrets: state.unsafe ? ["owner://PRODUCTION"] : [],
					...(adopt ? { existingId } : { freightId }),
				};
				const stepId = `web-${operation}`;
				const configDigest = previewConfigDigest(ctx.tenant, head, settings);
				const target = {
					app: "shop",
					campId: head.sourceCampId,
					provider: adopt ? "vercel" : "hobo",
					account: "account",
					project: "project",
					resourceId: "west",
					environment: "preview",
				};
				const snapshot: Omit<ReviewedPlan, "planDigest"> = {
					tenant: ctx.tenant,
					app: "shop",
					releaseId: digest(head.revision),
					generation: head.cycle ? 3 : head.revision === first.revision ? 1 : 2,
					expiresAt: initial + 3600000,
					currency: "USD",
					ceilingMinor: 50,
					projectedMinor: 25,
					stepOrder: [stepId],
					assignments: [
						{
							target,
							targetId: digest("target"),
							memberKey: "web",
							operation,
							stepId,
							capabilityRevision: "1",
							exposure: { unit: "requests", percent: 100 },
							assurance: adopt ? "provider-revision" : "identical-bytes",
							approvalScope: "preview",
							runtime: "static",
							recovery: "restore",
							mediaType: "text/html",
							predecessorId: "none",
							stateVersion: "v1",
							dependencyIds: [],
							costMinor: 25,
							configDigest,
							secretVersionDigests: settings.secrets.map(digest),
							evidenceDigests: [digest("evidence")],
							policyVersion: digest("policy"),
							compatibilityDigest: digest("compatibility"),
						},
					],
				};
				return {
					plan: { ...snapshot, planDigest: planIdentity(snapshot) },
					stepId,
					settings,
					fork: false,
					currentRevision: head.revision,
					...(head.cycle === undefined
						? undefined
						: { currentCycle: head.cycle }),
					maxTtlMs: 120000,
					quotaMinor: 100,
					maxActive: 3,
				};
			},
			async readAdopted(lease) {
				if (!state.available) throw new Error(secret);
				return {
					status: "ready",
					leaseId: lease.id,
					targetId: lease.targetId,
					releaseId: lease.releaseId,
					revision: lease.revision,
					configDigest: lease.configDigest,
					existingId: state.foreign ? digest("invalid") : lease.existingId,
					evidenceDigest: digest("verified"),
					resources: [{ id: existingId, owner: null }],
					url: `https://pv-${lease.id.slice(7, 55)}.internal.example.org`,
				};
			},
		};
		return createRepositoryPreviews(
			{
				tenant: ctx.tenant,
				now: ctx.now,
				store: {
					...store,
					async append(stream, events, opts) {
						const r = await store.append(stream, events, opts);
						if (events.some((e) => e.type === state.lose)) {
							if (state.lose === "hosting.PreviewAllocated")
								state.available = false;
							state.lose = "";
							throw new Error("interrupted after commit");
						}
						return r;
					},
				},
				credentials: {
					async resolve(ref, scope) {
						if (
							ref !== "owner://PREVIEW" ||
							scope !== "cd.webhook.verify" ||
							state.badSecret
						)
							throw new Error(secret);
						return { secret };
					},
				},
				async eligible() {
					return state.available;
				},
				async stage() {
					state.staged++;
					if (!state.exists) return;
					return {
						member: create(ReleaseMemberRecordSchema, {
							key: "web",
							type: "static",
							entry: "index.html",
							subject: { case: "content", value: sha256Digest(entry) },
						}),
						binding: create(ReleaseBindingRecordSchema, {
							key: "web",
							freightId,
						}),
						application: {
							entry,
							files: new Map([["index.html", entry]]),
							spec: {
								schemaVersion: "hobo.application/v1",
								bindle: "shop",
								version: "2.4.0",
								kind: "static",
								entry: "index.html",
								arch: "universal",
								platform: "portable",
								files: ["index.html"],
							},
						},
					};
				},
			},
			authority,
		);
	}
	let previews = make();
	function event(action: Delivery["action"]) {
		const id = `delivery-${deliveries.size}`;
		const body = JSON.stringify({
			action,
			id,
			repository: state.pull.head.repository,
		});
		deliveries.set(body, structuredClone({ pull: state.pull, action }));
		const timestampSeconds = Math.floor(state.now / 1000);
		return async (invalid = false) => {
			const result = await previews.handle(
				{
					method: "POST",
					path: "/events",
					headers: {
						"webhook-id": id,
						"webhook-timestamp": String(timestampSeconds),
						"webhook-signature": signWebhook({
							id,
							timestampSeconds,
							body,
							secret: invalid ? "wrong" : secret,
						}),
					},
					body: Buffer.from(body),
				},
				ctx,
			);
			const raw =
				result.body instanceof Uint8Array
					? Buffer.from(result.body).toString()
					: "";
			if (raw.includes(secret)) throw new Error("sensitive value leaked");
			return { status: result.status, data: parseJsonObject(raw) };
		};
	}
	return {
		state,
		ctx,
		event,
		async asset(url: string) {
			const result = await previews.handle(
				{
					method: "GET",
					path: "/files/",
					headers: { host: new URL(url).host },
					body: new Uint8Array(),
				},
				ctx,
			);
			return {
				status: result.status,
				text:
					result.body instanceof Uint8Array
						? Buffer.from(result.body).toString()
						: "",
			};
		},
		async sweep() {
			return previews.sweep(ctx);
		},
		async count(type: string) {
			let n = 0;
			for await (const { event } of store.readAll({ tenant: ctx.tenant }))
				if (event.type === type) n++;
			return n;
		},
		async reopen() {
			await store.close();
			store = open();
			state.available = true;
			previews = make();
		},
		async close() {
			await store.close();
			await rm(dataDir, { recursive: true, force: true });
		},
	};
}
