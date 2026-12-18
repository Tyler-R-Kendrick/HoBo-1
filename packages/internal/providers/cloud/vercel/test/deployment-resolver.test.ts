import { createHash } from "node:crypto";
import type {
	HttpTransport,
	ResolveRequest,
	ResourceMutationJournal,
	TransportRequest,
} from "@hobo/core";
import { ResourceMutationNotSentError } from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import {
	createVercelStaticDeploymentResolver,
	VERCEL_STATIC_DEPLOY_PRODUCT_ID,
} from "../src/deployment-resolver.js";
import {
	createVercelProductionAdapter,
	type VercelProductionSelection,
	vercelProductionCapabilities,
} from "../src/index.js";

const files = { "/index.html": "approved bytes" };
const marker = `sha256:${createHash("sha256")
	.update(JSON.stringify(["operation-1", files]))
	.digest("hex")}`;
const request: ResolveRequest = {
	ref: {
		slot: "web",
		productId: VERCEL_STATIC_DEPLOY_PRODUCT_ID,
		logicalId: "site",
	},
	desired: {
		projectId: "prj_owned",
		name: "site",
		operationId: "operation-1",
		files,
	},
	credentialRef: "hobo-secret://vercel/owned",
};
function journal(): ResourceMutationJournal {
	const entries = new Map<string, string>();
	const acknowledged = new Set<string>();
	return {
		persistence: "durable-cas",
		async inspect({ mutationId, requestDigest }) {
			const value = entries.get(mutationId);
			if (!value) return { status: "missing" };
			if (value !== requestDigest) throw new Error("digest differs");
			return {
				status: acknowledged.has(mutationId) ? "acknowledged" : "uncertain",
			};
		},
		async claim({ mutationId, requestDigest }) {
			const value = entries.get(mutationId);
			if (value !== undefined) {
				if (value !== requestDigest) throw new Error("digest differs");
				return { status: "uncertain" };
			}
			entries.set(mutationId, requestDigest);
			return { status: "claimed" };
		},
		async acknowledge(id) {
			acknowledged.add(id);
		},
		async uncertain() {},
	};
}
function fixture(
	config: {
		state?: string;
		foreignProject?: boolean;
		foreignTeam?: boolean;
		wrongMarker?: boolean;
		lostPost?: boolean;
		content?: string;
		missingPinned?: boolean;
		repeatCursor?: boolean;
		projectConfiguration?: Record<string, string | null>;
		deploymentUrl?: string;
	} = {},
) {
	let created = false;
	const calls: TransportRequest[] = [];
	const transport: HttpTransport = async (call) => {
		calls.push(call);
		const url = new URL(call.url);
		if (url.hostname.endsWith(".vercel.app"))
			return {
				status: 200,
				headers: {},
				body: config.content ?? files["/index.html"],
			};
		if (url.pathname.startsWith("/v9/projects/"))
			return {
				status: 200,
				headers: {},
				body: JSON.stringify({
					id: "prj_owned",
					accountId: "team_owned",
					framework: null,
					...config.projectConfiguration,
				}),
			};
		if (call.method === "DELETE") {
			created = false;
			return { status: 200, headers: {}, body: '{"state":"DELETED"}' };
		}
		if (call.method === "POST") {
			created = true;
			if (config.lostPost) throw new Error("response lost");
			return { status: 200, headers: {}, body: '{"id":"dpl_owned"}' };
		}
		if (url.pathname === "/v7/deployments")
			return {
				status: 200,
				headers: {},
				body: JSON.stringify({
					deployments: created
						? [{ uid: "dpl_owned", meta: { hoboOperation: marker } }]
						: [],
					pagination: { next: config.repeatCursor ? 100 : null },
				}),
			};
		if (config.missingPinned || !created)
			return { status: 404, headers: {}, body: "" };
		return {
			status: 200,
			headers: {},
			body: JSON.stringify({
				id: "dpl_owned",
				projectId: config.foreignProject ? "prj_foreign" : "prj_owned",
				team: { id: config.foreignTeam ? "team_foreign" : "team_owned" },
				meta: { hoboOperation: config.wrongMarker ? "wrong" : marker },
				readyState: config.state ?? "READY",
				url: config.deploymentUrl ?? "immutable.vercel.app",
			}),
		};
	};
	const resolver = createVercelStaticDeploymentResolver({
		teamId: "team_owned",
		resolveCredential: async () => "test-material",
		mutationJournal: journal(),
	});
	return {
		calls,
		transport,
		resolver,
		setCreated() {
			created = true;
		},
	};
}
describe("Vercel immutable static deployments", () => {
	it("creates only a preview in an already-scoped project and independently hashes served bytes", async () => {
		const f = fixture();
		const created = await f.resolver.reconcile(request, f.transport);
		expect(created.action).toBe("create");
		expect(created.outputs.ready).toBe(true);
		expect(created.outputs.servingEndpoint).toBe(
			"https://immutable.vercel.app",
		);
		expect(created.outputs.artifactDigest).toBe(
			`sha256:${createHash("sha256").update(JSON.stringify(files)).digest("hex")}`,
		);
		const post = f.calls.find((c) => c.method === "POST");
		expect(post).toBeDefined();
		const body = JSON.parse(post?.body ?? "{}");
		expect(body.target).toBeUndefined();
		expect(body.projectSettings).toBeUndefined();
		expect(body.project).toBe("prj_owned");
		expect(body.files).toEqual([
			{ file: "index.html", data: "approved bytes", encoding: "utf-8" },
		]);
		expect(
			f.calls.filter((c) => c.url.includes("immutable.vercel.app"))[0]?.headers
				.authorization,
		).toBeUndefined();
	});
	it("recovers the same deployment after a lost POST response without creating again", async () => {
		const f = fixture({ lostPost: true });
		await expect(f.resolver.reconcile(request, f.transport)).rejects.toThrow(
			"response lost",
		);
		const adopted = await f.resolver.reconcile(request, f.transport);
		expect(adopted.action).toBe("adopt");
		expect(adopted.physicalId).toBe("dpl_owned");
		expect(f.calls.filter((c) => c.method === "POST")).toHaveLength(1);
	});
	it("retains an uncertain journal when the result is absent and refuses a second POST", async () => {
		const f = fixture({ lostPost: true, missingPinned: true });
		await expect(f.resolver.reconcile(request, f.transport)).rejects.toThrow();
		await expect(f.resolver.reconcile(request, f.transport)).rejects.toThrow();
		expect(f.calls.filter((c) => c.method === "POST")).toHaveLength(1);
	});
	it.each([
		{ foreignProject: true },
		{ foreignTeam: true },
		{ wrongMarker: true },
	])("rejects foreign deployment identity %j", async (config) => {
		const f = fixture(config);
		f.setCreated();
		await expect(
			f.resolver.read?.(
				{ ...request, ref: { ...request.ref, physicalId: "dpl_owned" } },
				f.transport,
			),
		).rejects.toThrow(/identity|marker/);
		expect(f.calls.every((c) => c.method === "GET")).toBe(true);
	});
	it("reports a pending build without ready or artifact evidence", async () => {
		const f = fixture({ state: "BUILDING" });
		f.setCreated();
		const r = await f.resolver.read?.(
			{ ...request, ref: { ...request.ref, physicalId: "dpl_owned" } },
			f.transport,
		);
		expect(r?.outputs).toMatchObject({
			ready: false,
			operationConfirmed: false,
			lifecycleStatus: "pending",
		});
		expect(r?.outputs.artifactDigest).toBeUndefined();
		expect(r?.outputs.servingEndpoint).toBeUndefined();
	});
	it("does not replace observed bytes with the expected digest", async () => {
		const f = fixture({ content: "foreign bytes" });
		const r = await f.resolver.reconcile(request, f.transport);
		expect(r.outputs.artifactDigest).not.toBe(
			`sha256:${createHash("sha256").update(JSON.stringify(files)).digest("hex")}`,
		);
	});
	it("never recreates a missing pinned physical deployment", async () => {
		const f = fixture({ missingPinned: true });
		await expect(
			f.resolver.reconcile(
				{ ...request, ref: { ...request.ref, physicalId: "dpl_missing" } },
				f.transport,
			),
		).rejects.toThrow(/fresh deployment/);
		expect(f.calls.every((c) => c.method === "GET")).toBe(true);
	});
	it("refuses unbounded discovery without allocating resources", async () => {
		const f = fixture({ repeatCursor: true });
		await expect(f.resolver.reconcile(request, f.transport)).rejects.toThrow(
			/cursor/,
		);
		expect(f.calls.every((c) => c.method === "GET")).toBe(true);
	});
	it("deletes an unhealthy deployment using scoped native identity without depending on its public health", async () => {
		const f = fixture({ state: "ERROR" });
		f.setCreated();
		await f.resolver.delete(
			{ ...request, ref: { ...request.ref, physicalId: "dpl_owned" } },
			f.transport,
		);
		expect(f.calls.some((c) => c.method === "DELETE")).toBe(true);
		expect(f.calls.every((c) => new URL(c.url).host === "api.vercel.com")).toBe(
			true,
		);
	});
	it("refuses executable artifact configuration before network I/O", async () => {
		const f = fixture();
		await expect(
			f.resolver.reconcile(
				{
					...request,
					desired: { ...request.desired, files: { "/package.json": "{}" } },
				},
				f.transport,
			),
		).rejects.toThrow(/executable/);
		expect(f.calls).toHaveLength(0);
	});
	it("requires a durable mutation journal before POST", async () => {
		const f = fixture();
		const resolver = createVercelStaticDeploymentResolver({
			teamId: "team_owned",
			resolveCredential: async () => "material",
		});
		await expect(resolver.reconcile(request, f.transport)).rejects.toThrow(
			/journal/,
		);
		expect(f.calls.every((c) => c.method === "GET")).toBe(true);
	});
	it("refuses new deployment effects in a project with existing build/framework configuration", async () => {
		for (const projectConfiguration of [
			{ framework: "nextjs" },
			{ buildCommand: "npm run build" },
			{ installCommand: "npm install" },
			{ rootDirectory: "apps/web" },
		]) {
			const f = fixture({ projectConfiguration });
			await expect(f.resolver.reconcile(request, f.transport)).rejects.toThrow(
				/static project/,
			);
			expect(f.calls.every((c) => c.method === "GET")).toBe(true);
		}
	});
	it.each([
		"https://evil.example",
		"https://immutable.vercel.app.evil.example",
		"https://user:pass@immutable.vercel.app",
		"https://immutable.vercel.app/path?token=private",
	])(
		"refuses native serving endpoint outside immutable hosting scope %s",
		async (deploymentUrl) => {
			const f = fixture({ deploymentUrl });
			f.setCreated();
			await expect(
				f.resolver.read?.(
					{ ...request, ref: { ...request.ref, physicalId: "dpl_owned" } },
					f.transport,
				),
			).rejects.toThrow(/hosting authority/);
			expect(
				f.calls.every((c) => new URL(c.url).host === "api.vercel.com"),
			).toBe(true);
		},
	);
});

const selection: VercelProductionSelection = {
	teamId: "team_owned",
	projectId: "prj_owned",
	deploymentId: "dpl_next",
	previousDeploymentId: "dpl_old",
	domains: ["shop.example"],
};
function production() {
	const calls: TransportRequest[] = [];
	const state = {
		current: "dpl_old",
		alias: "dpl_old",
		expectedDomain: "shop.example",
		autoAssign: false,
		team: "team_owned",
		project: "prj_owned",
		ready: "READY",
		environment: "production",
		oldAvailable: true,
		approved: true,
		staged: true,
		lost: false,
		pending: 0,
		drift: false,
		canObserve: true,
		job: null as null | {
			fromDeploymentId: string;
			toDeploymentId: string;
			type: string;
			jobStatus: string;
			requestedAt: number;
		},
	};
	const ok = (body: JsonObject, status = 200) => ({
		status,
		body: JSON.stringify(body),
		headers: {},
	});
	const transport: HttpTransport = async (call) => {
		calls.push(call);
		const url = new URL(call.url);
		const path = url.pathname;
		if (url.searchParams.get("teamId") !== "team_owned")
			throw new Error("missing team");
		if (call.method === "POST") {
			const toDeploymentId = path.split("/").at(-1) ?? "";
			state.job = {
				fromDeploymentId: state.current,
				toDeploymentId,
				type: path.includes("/promote/") ? "promote" : "rollback",
				jobStatus: "pending",
				requestedAt: 1734050000000,
			};
			if (state.lost) throw new Error("synthetic-credential");
			return ok({}, 202);
		}
		if (path === "/v9/projects/prj_owned") {
			if (!state.canObserve) throw new Error("synthetic-credential");
			if (state.job?.jobStatus === "pending" && state.pending-- <= 0) {
				state.current = state.job.toDeploymentId;
				if (!state.drift) state.alias = state.current;
				state.job.jobStatus = "succeeded";
				state.staged = false;
			}
			return ok({
				id: "prj_owned",
				accountId: "team_owned",
				targets:
					state.current === "none"
						? {}
						: { production: { id: state.current, readyState: "READY" } },
				autoAssignCustomDomains: state.autoAssign,
				lastAliasRequest: state.job,
			});
		}
		if (path === "/v9/projects/prj_owned/domains")
			return ok({
				domains: [{ name: state.expectedDomain, verified: true }],
				pagination: { next: null },
			});
		if (path === "/v4/aliases/shop.example")
			return state.alias === "none"
				? ok({}, 404)
				: ok({
						alias: "shop.example",
						projectId: "prj_owned",
						deploymentId: state.alias,
					});
		if (path.startsWith("/v13/deployments/")) {
			const id = path.split("/").at(-1) ?? "";
			if (id === "dpl_old" && !state.oldAvailable) return ok({}, 404);
			return ok({
				id,
				projectId: state.project,
				team: { id: state.team },
				target: id === "dpl_preview" ? null : state.environment,
				readyState: id === "dpl_next" ? state.ready : "READY",
				readySubstate:
					id === "dpl_next" && state.staged ? "STAGED" : "PROMOTED",
				url: "looks-live.vercel.app",
			});
		}
		throw new Error("unexpected provider endpoint");
	};
	const durable = journal();
	const reconciled: string[] = [];
	const connect = () =>
		createVercelProductionAdapter(
			{
				teamId: "team_owned",
				async resolveCredential(ref) {
					if (ref !== request.credentialRef)
						throw new Error("invalid reference");
					return "synthetic-credential";
				},
				async verifyProjectControl(input) {
					return (
						input.teamId === "team_owned" &&
						input.projectId === "prj_owned" &&
						state.approved
					);
				},
				mutationJournal: durable,
				mutationScope: {
					persistence: "durable-cas",
					async reconcile(scope) {
						reconciled.push(scope.operation.mutationId);
					},
					async run(_scope, action) {
						try {
							return await action();
						} catch (error) {
							if (error instanceof ResourceMutationNotSentError)
								throw error.refusal;
							throw error;
						}
					},
				},
			},
			transport,
			"hobo-secret://vercel/owned",
		);
	return {
		state,
		calls,
		connect,
		adapter: connect(),
		reconciled,
		writes: () =>
			calls
				.filter((c) => c.method !== "GET")
				.map((c) => [c.method, new URL(c.url).pathname, c.body]),
	};
}

describe("Vercel production revisions", () => {
	it("inspects without mutation, observes production aliases after a lost response and restores the prior production ID", async () => {
		const f = production();
		const observed = await f.adapter.inspect(selection);
		expect(observed).toMatchObject({
			currentDeploymentId: "dpl_old",
			status: "eligible",
			readySubstate: "STAGED",
			autoAssignCustomDomains: false,
			domainsConfirmed: false,
		});
		expect(
			vercelProductionCapabilities(observed).map((c) => c.operation),
		).toEqual(["inspect", "promote"]);
		expect(f.writes()).toEqual([]);
		f.state.lost = true;
		f.state.pending = 1;
		const deployed = await f.adapter.promote(selection, "approve-1");
		expect(deployed).toMatchObject({
			status: "serving",
			currentDeploymentId: "dpl_next",
			domainsConfirmed: true,
			jobStatus: "succeeded",
		});
		expect(JSON.stringify(deployed)).not.toContain("synthetic-credential");
		await expect(f.connect().promote(selection, "approve-1")).resolves.toEqual(
			deployed,
		);
		const restore = {
			...selection,
			previousDeploymentId: "dpl_next",
			deploymentId: "dpl_old",
		};
		expect(
			vercelProductionCapabilities(await f.adapter.inspect(restore)).map(
				(c) => c.operation,
			),
		).toEqual(["inspect", "restore"]);
		await expect(
			f.adapter.restore(restore, "restore-1"),
		).resolves.toMatchObject({
			status: "serving",
			currentDeploymentId: "dpl_old",
			domainsConfirmed: true,
		});
		expect(f.writes()).toEqual([
			["POST", "/v10/projects/prj_owned/promote/dpl_next", undefined],
			["POST", "/v1/projects/prj_owned/rollback/dpl_old", undefined],
		]);
	});
	it("requires a staged deployment for first production assignment and refuses restoration without a predecessor", async () => {
		const f = production();
		f.state.current = "none";
		f.state.alias = "none";
		f.state.staged = false;
		const first = { ...selection, previousDeploymentId: "none" };
		expect(
			vercelProductionCapabilities(await f.adapter.inspect(first)).map(
				(c) => c.operation,
			),
		).toEqual(["inspect"]);
		await expect(f.adapter.restore(first, "restore")).rejects.toMatchObject({
			code: "RECOVERY_UNAVAILABLE",
		});
		expect(f.writes()).toEqual([]);
		f.state.staged = true;
		await expect(f.adapter.promote(first, "first")).resolves.toMatchObject({
			status: "serving",
			domainsConfirmed: true,
		});
		expect(f.writes()).toEqual([
			["POST", "/v10/projects/prj_owned/promote/dpl_next", undefined],
		]);
	});
	it("polls the original pending job after restart without repeating the promote", async () => {
		const f = production();
		f.state.pending = 5;
		f.state.lost = true;
		await expect(f.adapter.promote(selection, "op")).resolves.toMatchObject({
			status: "pending",
			jobStatus: "pending",
			requestedAt: 1734050000000,
			currentDeploymentId: "dpl_old",
		});
		await expect(f.connect().promote(selection, "op")).resolves.toMatchObject({
			status: "serving",
		});
		expect(f.writes()).toHaveLength(1);
	});
	it("rejects a replacement job even with the same from and to IDs after a restart", async () => {
		const f = production();
		f.state.pending = 8;
		await expect(f.adapter.promote(selection, "op")).resolves.toMatchObject({
			status: "pending",
		});
		if (!f.state.job) throw new Error("missing provider job");
		f.state.job.requestedAt++;
		await expect(f.connect().promote(selection, "op")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(f.writes()).toHaveLength(1);
	});
	it("reconciles only the original claimed and completed provider job without another send", async () => {
		const f = production();
		const observe = () => f.connect().reconcile(selection, "op", "promote");
		await expect(observe()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(f.calls).toHaveLength(0);
		f.state.pending = 3;
		await expect(f.adapter.promote(selection, "op")).resolves.toMatchObject({
			status: "pending",
		});
		if (!f.state.job) throw new Error("expected pending job");
		const job = { ...f.state.job, jobStatus: "succeeded" };
		Object.assign(f.state, {
			staged: false,
			current: "dpl_next",
			alias: "dpl_next",
		});
		for (const replacement of [
			null,
			{ ...job, type: "rollback" },
			{ ...job, requestedAt: job.requestedAt + 1 },
		]) {
			f.state.job = replacement;
			await expect(observe()).rejects.toMatchObject({ code: "CONFLICT" });
		}
		f.state.job = job;
		await expect(
			f.connect().reconcile(selection, "op", "rollback"),
		).rejects.toMatchObject({ code: "CONFLICT" });
		f.state.alias = "dpl_old";
		await expect(observe()).rejects.toMatchObject({ code: "STALE_PLAN" });
		expect(f.reconciled).toEqual([]);
		f.state.alias = "dpl_next";
		await expect(observe()).resolves.toMatchObject({ status: "serving" });
		expect(f.reconciled).toEqual([
			JSON.stringify(["vercel.production", "team_owned", "prj_owned", "op"]),
		]);
		expect(f.writes()).toHaveLength(1);
	});
	it("requires observed serving domains even after a successful provider job", async () => {
		const f = production();
		f.state.drift = true;
		await expect(f.adapter.promote(selection, "op")).rejects.toMatchObject({
			code: "UNKNOWN_OUTCOME",
		});
		await expect(f.connect().promote(selection, "op")).rejects.toMatchObject({
			code: "STALE_PLAN",
		});
		expect(f.writes()).toHaveLength(1);
	});
	it("refuses preview conversion and refuses to restore a never-promoted revision", async () => {
		const f = production();
		await expect(
			f.adapter.promote({ ...selection, deploymentId: "dpl_preview" }, "op"),
		).rejects.toMatchObject({ code: "BUILD_REQUIRED" });
		await expect(f.adapter.restore(selection, "op")).rejects.toMatchObject({
			code: "RECOVERY_UNAVAILABLE",
		});
		await expect(
			f.adapter.promote({ ...selection, teamId: "team_other" }, "op"),
		).rejects.toMatchObject({ code: "WRONG_TARGET" });
		f.state.canObserve = false;
		await expect(f.adapter.inspect(selection)).rejects.toMatchObject({
			code: "INSUFFICIENT_EVIDENCE",
			message: "Vercel did not supply complete production evidence.",
		});
		expect(f.writes()).toEqual([]);
	});
	it.each([
		[{ approved: false }, "APPROVAL_REQUIRED"],
		[{ project: "prj_foreign" }, "WRONG_TARGET"],
		[{ team: "team_foreign" }, "WRONG_TARGET"],
		[{ ready: "QUEUED" }, "SOURCE_PENDING"],
		[{ environment: "staging" }, "BUILD_REQUIRED"],
		[{ staged: false }, "WRONG_TARGET"],
		[{ oldAvailable: false }, "RECOVERY_UNAVAILABLE"],
		[{ autoAssign: true }, "CONFLICT"],
		[{ alias: "dpl_other" }, "STALE_PLAN"],
		[{ expectedDomain: "drift.example" }, "STALE_PLAN"],
		[{ current: "dpl_other" }, "STALE_PLAN"],
		[
			{
				job: {
					fromDeploymentId: "dpl_old",
					toDeploymentId: "dpl_another",
					jobStatus: "in-progress",
					type: "promote",
					requestedAt: 1734050000000,
				},
			},
			"CONFLICT",
		],
	] as const)(
		"rejects unsafe transitions before dispatch for %o",
		async (patch, code) => {
			const f = production();
			Object.assign(f.state, patch);
			await expect(f.adapter.promote(selection, "op")).rejects.toMatchObject({
				code,
			});
			expect(f.writes()).toEqual([]);
		},
	);
});
