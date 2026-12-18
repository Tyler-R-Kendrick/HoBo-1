import { createHash, createSecretKey } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import { canonicalJson } from "@hobo/cd-core/boundary";
import { projectReleaseUpgrade } from "@hobo/cd-core/compose";
import { planIdentity } from "@hobo/cd-core/promotion";
import {
	createCdControlApi,
	createReleaseActionService,
	createReleaseContinuation,
	parseReleaseActionRequest,
} from "@hobo/cd-core/service";
import { expect, type TestContext } from "vitest";
import type { ManagedRelease } from "../../src/_generated/cue/controller/types.js";
import type { ProductionController } from "../../src/cd-production-controller.js";
import { openProductionController } from "../../src/cd-production-controller.js";
import { bindHostedRelease } from "../../src/cd-release-hosts.js";
import { stageReleaseApplication } from "../../src/cd-release-sources.js";
import type { CdRuntime } from "../../src/cd-runtime.js";
import { parseJsonObject } from "../../src/json.js";
import { configuration } from "./cd-production-controller.js";
import { published, releaseFixture } from "./cd-release-inputs.js";
import { servePublishedSources } from "./cd-source-server.js";

const hash = (s: string) => sha256Digest(Buffer.from(s));
const tenant = "local";
const app = "shop";
const credentialRef = "owner://NETLIFY_RELEASE";
const register = "owner://HOBO_CD_RELEASE_CONTROLLER";

export function netlifySite(files: ReadonlyMap<string, Uint8Array>) {
	let posts = 0;
	let title = "";
	const fetchImpl: typeof fetch = async (url, init) => {
		const req = new Request(url, init);
		const u = new URL(req.url);
		const site = u.pathname.includes("/sites/sitetwo") ? "sitetwo" : "site";
		const name = site === "site" ? "checkout" : "second";
		if (
			["draft--checkout.netlify.app", "draft--second.netlify.app"].includes(
				u.hostname,
			)
		) {
			const content = files.get(u.pathname.slice(1));
			return content
				? new Response(Uint8Array.from(content))
				: new Response(null, { status: 404 });
		}
		if (u.hostname !== "api.netlify.com") throw new Error("Unexpected host");
		if (u.pathname.endsWith(`/sites/${site}`))
			return Response.json({
				id: site,
				name,
				account_id: "team",
				ssl_url: `https://${name}.netlify.app`,
				published_deploy: {
					state: "ready",
					id: "old",
					site_id: site,
					locked: false,
				},
				build_settings: {},
			});
		if (u.pathname.endsWith("/files"))
			return Response.json(
				[...files].map(([path, bytes]) => ({
					path: `/${path}`,
					size: bytes.length,
					sha: createHash("sha1").update(bytes).digest("hex"),
				})),
			);
		if (req.method === "POST") {
			posts++;
			title = u.searchParams.get("title") ?? "";
		}
		return Response.json({
			id: "draft",
			site_id: site,
			locked: false,
			state: "ready",
			draft: true,
			title,
			deploy_ssl_url: `https://draft--${name}.netlify.app`,
			required: [],
		});
	};
	return {
		fetchImpl,
		get posts() {
			return posts;
		},
	};
}
export async function reviewedRead(
	runtime: CdRuntime,
	input:
		| { operationId: string | undefined }
		| {
				planId: string;
				actor: string;
				details: ProductionController["details"];
		  },
) {
	const ctx =
		"actor" in input
			? {
					...runtime.ctx,
					principal: { kind: "user" as const, id: input.actor },
				}
			: runtime.ctx;
	const api = createCdControlApi({
		cd: runtime.cd,
		tenant,
		store: runtime.store,
		now: runtime.ctx.now,
		releaseReads: {
			cursorKey: createSecretKey(Buffer.alloc(32)),
			...("details" in input && input.details && { details: input.details }),
			async authenticate() {
				return { apps: [app], ctx };
			},
		},
	});
	const page = await api.handle(
		{
			method: "GET",
			headers: {},
			path:
				"planId" in input
					? `/v1/cd/plans/${input.planId}`
					: `/v1/cd/operations/${input.operationId}`,
			body: new Uint8Array(),
		},
		AbortSignal.timeout(5000),
	);
	if (!(page.body instanceof Uint8Array))
		throw new Error("Missing review response");
	return parseJsonObject(new TextDecoder().decode(page.body)).value;
}
export async function reviewedWorker(
	runtime: CdRuntime,
	bound: ReturnType<ProductionController["bind"]>,
	id: string,
	operator: "executor" | "responder" = "executor",
) {
	const authority = hash(`reviewed ${operator}`);
	const follow = createReleaseContinuation({
		tenant,
		app,
		store: runtime.store,
		holderId: "host",
		async restore(digest) {
			if (digest === authority) return { kind: "user", id: operator };
		},
		ports: {
			...bound,
			async role(actor) {
				if (actor.id === operator)
					return operator === "executor" ? "executor" : "incident-operator";
			},
		},
	});
	const actions = await reviewedActions(
		runtime,
		{
			...bound,
			controller: {
				...bound.controller,
				async dispatch(command, ctx) {
					return command.request.verb === "execute" ||
						command.request.verb === "recover"
						? follow.submit(command, ctx, authority)
						: bound.controller.dispatch(command, ctx);
				},
			},
		},
		id,
	);

	return {
		...actions,
		service: { dispatch: actions.service.dispatch },
		tick: () => follow.tick(runtime.ctx),
	};
}
async function reviewedActions(
	runtime: CdRuntime,
	bound: ReturnType<ProductionController["bind"]>,
	id: string,
) {
	const { ctx } = runtime;
	const base = {
		v: 1 as const,
		app,
		reason: "review staged release",
		subjectId: id,
	};
	const lookup = parseReleaseActionRequest({
		...base,
		verb: "propose",
		idempotencyKey: "lookup",
		expectedVersion: 0,
		params: { targetId: hash("unselected") },
	});
	if (!lookup) throw new Error("Bad request");
	const inspect = () => bound.current(lookup, ctx);
	const subject = await inspect();
	if (!subject) throw new Error("Missing subject");
	const { targetId, planDigest } = subject;
	const service = createReleaseActionService({
		...bound,
		tenant,
		journal: runtime.store,
		async role(actor) {
			return actor.id === "author"
				? "proposal-agent"
				: actor.id === "approver"
					? "approver"
					: actor.id === "responder"
						? "incident-operator"
						: "executor";
		},
		sources: {
			async inspect() {
				throw new Error("Unexpected source");
			},
		},
		releases: {
			async adopt() {
				throw new Error("Unexpected write");
			},
		},
	});
	const command = (
		verb: "approve" | "execute" | "recover",
		key: string,
		actor: string,
	) =>
		service.dispatch(
			{
				...base,
				verb,
				idempotencyKey: key,
				expectedVersion: verb === "approve" ? 1 : 2,
				params: { planDigest },
			},
			{ ...ctx, principal: { kind: "user", id: actor } },
		);
	return { base, inspect, targetId, planDigest, service, command };
}
export function releaseGates(
	{ ctx }: CdRuntime,
	cutover: ProductionController["cutover"],
	legacyDigest: ReturnType<typeof hash>,
) {
	const administrator = {
		...ctx,
		principal: { kind: "user" as const, id: "admin" },
	};
	async function enable(
		row: ManagedRelease,
		targetId: ReturnType<typeof hash>,
	) {
		if (!cutover) throw new Error("Missing cohort");
		const { expiresAt } = row;
		const cohort = {
			tenant,
			app,
			targetId,
			capability: row.target.provider === "yard" ? "deploy" : "stage",
		};
		row.gate = {
			legacyDigest,
			approvals: hash("approvals"),
			retention: hash("retention"),
			recovery: hash("recovery"),
			observedRevision: row.predecessorId,
			expectedRevision: row.predecessorId,
			generation: 1,
			version: 0,
			approvedAt: ctx.now(),
			expiresAt,
			allowed: true,
			credentialsReady: true,
			writers: [{ version: 2, drained: false }],
			administrator: "admin",
		};
		const comparison = await cutover.administer(
			{ cohort, action: "compare", version: 0 },
			administrator,
		);
		expect(comparison).toMatchObject({ ok: true, value: { canEnable: true } });
		if (
			!comparison.ok ||
			!("comparison" in comparison.value) ||
			!comparison.value.comparison
		)
			throw new Error("No comparison");
		for (const mode of ["shadow", "enabled"] as const) {
			const approval = hash(mode + targetId);
			const { version } = row.gate;
			row.gate.change = {
				approval,
				mode,
				comparison: comparison.value.comparison,
				proposer: hash("a"),
				approver: hash("b"),
				approvedAt: ctx.now(),
				expiresAt,
			};
			const change = await cutover.administer(
				{
					cohort,
					version,
					approval,
					comparison: comparison.value.comparison,
					action: mode === "shadow" ? "shadow" : "enable",
				},
				administrator,
			);
			expect(change).toMatchObject({ ok: true });
			row.gate.version++;
		}
	}

	return enable;
}
export type PreparedReview = Awaited<ReturnType<typeof prepareReview>>;

export async function prepareReview(graph: boolean, context: TestContext) {
	const home = await mkdtemp(join(tmpdir(), "controller-"));
	context.onTestFinished(() => rm(home, { recursive: true, force: true }));
	const server = await servePublishedSources();
	context.onTestFinished(() => server.close());
	const { id, runtime, submit, state } = await releaseFixture(
		home,
		"https",
		false,
		server.transfer,
	);
	context.onTestFinished(() => runtime.close());
	expect((await submit()).ok).toBe(true);
	const { ctx, cd } = runtime;
	const evidence = (await cd.releases.get(id, ctx))?.bindings[0]
		?.evidenceRefs[0];
	if (!evidence) throw new Error("Missing adoption evidence");
	const issuedAt = ctx.now();
	const expiresAt = issuedAt + 90000;

	const active = configuration(id, evidence, issuedAt);
	const second = structuredClone(active);
	second.stepId = "publishwest";
	second.target.campId = "east";
	second.target.project = "sitetwo";
	second.target.resourceId = "https://second.netlify.app";
	second.dependsOn = [active.stepId];
	for (const row of second.dependencies) row.dependency = active.stepId;
	if (graph) {
		active.ceilingMinor = 16;
		second.ceilingMinor = 16;
	}
	const roles = new Map([
		["author", "proposal-agent"],
		["approver", "approver"],
		["executor", "executor"],
	] as const);
	const reads: string[] = [];
	const controller = await openProductionController(
		home,
		tenant,
		{
			async resolve(ref) {
				reads.push(ref);
				if (ref === register)
					return {
						token: JSON.stringify({
							tenant,
							v: 1,
							...(graph ? { steps: [active, second] } : { active }),
						}),
					};
				if (ref !== "owner://HOBO_CD_OPERATOR_HOST")
					throw new Error("Unexpected credential request");
				return {
					token: JSON.stringify({
						tenant,
						v: 1,
						audience: "cd-operator",
						origin: "https://acme.example",
						grants: [...roles].map(([actor, role]) => ({
							actor,
							role,
							sessionDigest: hash(actor),
							apps: [app],
							issuedAt,
							expiresAt,
						})),
					}),
				};
			},
		},
		async (subject) => ({
			tenant,
			stateVersion: active.stateVersion,
			promotions: [],
			observed: {
				targetId: subject.targetId,
				revision: active.predecessorId,
				currentVersion: active.predecessorId,
				previousVersion: "old",
				observedAt: issuedAt,
				exposure: { unit: "requests", numerator: 100, denominator: 100 },
			},
		}),
	);
	if (!controller) throw new Error("Missing controller");
	const hosted = controller.runtime.hostedRelease;
	if (!hosted) throw new Error("Missing provider");
	const staged = await stageReleaseApplication(runtime, id, "web");
	if (!staged.ok) throw new Error("Missing retained content");
	const files = staged.value.application.files;
	const site = netlifySite(files);
	const bound = controller.bind({
		...runtime,
		hostedRelease: (plan) =>
			bindHostedRelease(
				runtime,
				plan,
				{
					...hosted,
					fetchImpl: site.fetchImpl,
					credentials: {
						async resolve(ref) {
							reads.push(ref);
							if (ref !== credentialRef)
								throw new Error("Unexpected credential request");
							return { token: "scoped" };
						},
					},
					http: async () => {
						throw new Error("Unexpected network");
					},
				},
				(session, id, key) =>
					stageReleaseApplication({ ...runtime, ctx: session.ctx }, id, key),
			),
	});
	const { base, inspect, targetId, planDigest, service, command } =
		await reviewedActions(runtime, bound, id);
	const preview = await service.preview(
		{
			...base,
			verb: "propose",
			idempotencyKey: "proposal",
			expectedVersion: 0,
			params: { targetId },
		},
		{ ...ctx, principal: { kind: "user", id: "author" } },
	);
	if (!preview.ok) throw Error(preview.reason);
	expect((await inspect())?.version).toBe(0);
	expect(reads).not.toContain(credentialRef);
	const proposed = await service.dispatch(preview.command, {
		...ctx,
		principal: { kind: "user", id: "author" },
	});
	expect(proposed.reason).toBe("ACCEPTED");
	expect((await inspect())?.version).toBe(1);
	active.costMinor = 8;
	expect((await command("approve", "stale", "approver")).reason).toBe(
		"STALE_PLAN",
	);
	active.costMinor = 7;
	expect((await command("approve", "review", "approver")).reason).toBe(
		"ACCEPTED",
	);
	expect((await command("approve", "review", "approver")).reason).toBe(
		"ACCEPTED",
	);
	expect((await inspect())?.version).toBe(2);
	expect((await command("execute", "unadmitted", "executor")).reason).toBe(
		"APPROVAL_REQUIRED",
	);
	if (graph) {
		second.costMinor = 8;
		expect((await command("execute", "edited-step", "executor")).reason).toBe(
			"STALE_PLAN",
		);
		second.costMinor = 7;
		second.quote.reservedMinor = 10;
		expect(
			(await command("execute", "aggregate-overrun", "executor")).reason,
		).toBe("APPROVAL_REQUIRED");
		second.quote.reservedMinor = 7;
	}
	active.quote.costMinor = 9;
	expect((await command("execute", "over-budget", "executor")).reason).toBe(
		"APPROVAL_REQUIRED",
	);
	expect(reads).not.toContain(credentialRef);
	active.quote.costMinor = 7;
	const cutover = controller.cutover;
	const proof = parseDigest(evidence);
	if (!cutover || !proof) throw new Error("Missing cutover");
	const projection = await projectReleaseUpgrade({
		tenant,
		store: runtime.store,
		resolve: async () => ({
			release: JSON.stringify(published.fixture.release),
			evidenceDigest: proof,
		}),
		verifyNormalized: async () => staged.ok,
	});
	if (!projection.ok) throw new Error("Cannot project");
	const { camps, freight, holds } = projection.value;
	const enable = releaseGates(
		runtime,
		cutover,
		planIdentity({ camps, freight, holds }),
	);
	async function enableFirst() {
		await enable(active, targetId);
		roles.delete("approver");
		expect((await command("execute", "revoked", "executor")).reason).toBe(
			"REVOKED",
		);
		expect(site.posts).toBe(0);
		roles.set("approver", "approver");
	}
	async function dispatchFirst() {
		const result = await command("execute", "dispatch", "executor");
		expect(result.reason).toBe("ACCEPTED");
		expect(site.posts).toBe(1);
		return result;
	}
	async function replayFirst(
		result: Awaited<ReturnType<typeof dispatchFirst>>,
	) {
		expect(await command("execute", "dispatch", "executor")).toEqual(result);
		expect((await command("execute", "advance", "executor")).reason).toBe(
			"ACCEPTED",
		);
		expect(site.posts).toBe(1);
	}

	async function advance(result: Awaited<ReturnType<typeof dispatchFirst>>) {
		expect(result.evidenceRefs).toHaveLength(4);
		expect(result.evidenceRefs[0]).toBe(planDigest);
		const operationId = result.evidenceRefs[1];
		if (!operationId) throw new Error("Missing operation");
		expect(operationId).toBe(result.operationId);
		state.clock += 61000;
		active.history = [1, 60001].map((offset) => ({
			operationId,
			evidenceDigest: hash(String(offset)),
			revision: "draft",
			observedAt: issuedAt + offset,
			windowStart: issuedAt + offset - 1,
			windowEnd: issuedAt + offset,
			numerator: 4,
			denominator: 4,
		}));
		expect((await command("execute", "soaked", "executor")).reason).toBe(
			"ACCEPTED",
		);
		expect(site.posts).toBe(1);
		const secondId = hash(
			`hobo.target.v1\n${canonicalJson({ ...second.target })}`,
		);
		await enable(second, secondId);
		const done = await command("execute", "gated", "executor");
		expect(done.reason).toBe("ACCEPTED");
		expect(site.posts).toBe(2);
		expect((await command("execute", "reconcile", "executor")).reason).toBe(
			"ACCEPTED",
		);
		expect(site.posts).toBe(2);
	}

	const assertStale = async () => {
		active.sourceEvidence = hash("incorrect");
		expect(await inspect()).toBeUndefined();
	};
	return { enableFirst, dispatchFirst, replayFirst, advance, assertStale };
}
