import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	type CdContext,
	ReleaseBindingRecordSchema,
	ReleaseRecordedRecordSchema,
} from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { parseRelease, releaseId } from "@hobo/cd-core/freight";
import { planIdentity } from "@hobo/cd-core/promotion";
import { releaseOperationId } from "@hobo/cd-core/reconcile";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { afterEach, describe, expect, it } from "vitest";
import type { ApplicationSpec } from "../src/cd-application.js";
import type { HostedStep } from "../src/cd-release-host-adapters.js";
import {
	createHostedReleaseBindings,
	hostedConfigurationDigest,
} from "../src/cd-release-hosts.js";
import {
	type Case,
	cases,
	html,
	imageHash,
	routes,
	selection,
	zip,
} from "./support/release-host-fixtures.js";

const at = Date.parse("2026-11-12T00:00:00Z");
const ctx: CdContext = {
	tenant: "north",
	principal: { kind: "service", id: "release-controller" },
	now: () => at,
};
const hash = (s: string) => sha256Digest(Buffer.from(s));
const close: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const fn of close.splice(0)) await fn();
});

async function fixture(
	item: Case,
	mismatch = false,
	draft?: { ready: boolean },
	canary?: "matched" | "wrong-lane" | "wrong-prior" | "placeholder",
) {
	const dataDir = await mkdtemp(join(tmpdir(), "hosted-release-"));
	const open = () =>
		createRuntimeLocalEventStore({
			dataDir,
			clock: createManualClock(new Date(at).toISOString()),
		});
	let store = open();
	close.push(async () => {
		await store.close();
		await rm(dataDir, { recursive: true, force: true });
	});
	const operation = draft ? "stage" : item.operation;
	let config = selection(item.route);
	if (draft && config.provider === "netlify") {
		const { deployId: _, ...candidate } = config;
		config = {
			...candidate,
			target: { ...candidate.target, environment: "candidate" },
		};
	}
	const { target, memberKey: key } = config;
	const remote = routes(item);
	if (draft) {
		const regular = remote.fetchImpl;
		let title = "";
		remote.fetchImpl = async (input, init) => {
			const request = new Request(input, init);
			const url = new URL(request.url);
			const deployment = () => ({
				id: "preview",
				site_id: "store",
				title,
				draft: true,
				state: draft.ready ? "ready" : "processing",
				deploy_ssl_url: "https://preview--checkout.netlify.app",
			});
			if (url.pathname.endsWith("/sites/store/deploys")) {
				if (request.method === "POST") {
					remote.writes.push(request.method);
					title = url.searchParams.get("title") ?? "";
					return Response.json(deployment(), { status: 201 });
				}
				return Response.json([deployment()]);
			}
			if (url.pathname.endsWith("/sites/store/deploys/preview"))
				return Response.json(deployment());
			return regular(input, init);
		};
	}
	const bytes = item.route === "zip" ? zip : html;
	const entry = item.route === "zip" ? "app.zip" : "index.html";
	const revision = item.route === "vercel" || item.route === "cloudflare";
	const linux = item.type === "oci" || item.type === "lambda";
	const selected = mismatch
		? {
				key,
				type: "desktop",
				entry: "shop.deb",
				os: "linux",
				arch: "x64",
				content: sha256Digest(bytes),
			}
		: {
				key,
				type: item.type,
				os: linux ? "linux" : "portable",
				arch: linux ? "arm64" : "universal",
				...(revision
					? {
							entry: "",
							revision: {
								provider: target.provider,
								account: target.account,
								project: target.project,
								id: item.observed,
							},
						}
					: item.type === "oci"
						? { entry: "", content: imageHash }
						: { content: sha256Digest(bytes), entry }),
			};
	const parsed = parseRelease(
		JSON.stringify({
			v: 1,
			app: target.app,
			version: "2.0.0",
			members: [selected],
		}),
	);
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.reasons));
	const release = parsed.value;
	const member = release.members[0];
	if (!member) throw new Error("Missing test member");
	const id = releaseId(release);
	const binding = create(ReleaseBindingRecordSchema, {
		key,
		freightId: hash("freight"),
		evidenceRefs: [hash("origin")],
	});
	const view = create(ReleaseRecordedRecordSchema, {
		releaseId: id,
		release,
		bindings: [binding],
	});
	const step: HostedStep = {
		target,
		memberKey: key,
		stepId: "publish",
		operation,
		exposure: {
			unit: item.route === "cluster" ? "assignments" : "requests",
			percent: 100,
		},
		assurance: revision ? "provider-revision" : "identical-bytes",
		approvalScope: "release.production",
		recovery: "restore",
		mediaType: linux ? "application/octet-stream" : "application/json",
		runtime: linux ? "linux" : "portable",
		predecessorId: item.previous,
		stateVersion: item.state,
		dependencyIds: [],
		costMinor: 50,
		configDigest: hostedConfigurationDigest(config),
		secretVersionDigests: [hash("credential-version")],
		evidenceDigests: [hash("approval")],
		policyVersion: hash("v1"),
		compatibilityDigest: hash("compatible"),
		capabilityRevision: "v1",
		targetId: hash(JSON.stringify(target)),
	};
	const five: HostedStep = {
		...step,
		stepId: "five",
		exposure: { unit: "requests", percent: 5 },
		...(canary === "wrong-lane" ? { targetId: hash("other") } : undefined),
	};
	const quarter: HostedStep = {
		...step,
		stepId: "quarter",
		exposure: { unit: "requests", percent: 25 },
		dependencyIds: ["five"],
		stateVersion:
			canary === "wrong-prior"
				? "receipt/other"
				: canary === "placeholder"
					? "receipt/"
					: "receipt/five",
	};
	const full: HostedStep = {
		...step,
		stepId: "full",
		dependencyIds: ["quarter"],
		stateVersion: "receipt/quarter",
	};
	const assignments = canary ? [five, quarter, full] : [step];
	const snapshot = {
		tenant: ctx.tenant,
		app: target.app,
		releaseId: id,
		generation: 1,
		expiresAt: at + 60000,
		currency: "USD",
		ceilingMinor: 50 * assignments.length,
		projectedMinor: 50 * assignments.length,
		assignments,
		stepOrder: assignments.map((a) => a.stepId),
	};
	const plan = { ...snapshot, planDigest: planIdentity(snapshot) };
	const reference = (step: HostedStep) => ({
		operationId: releaseOperationId({
			plan,
			targetId: step.targetId,
			action: step.operation,
			stepId: step.stepId,
		}),
		requestDigest: step.configDigest,
		fence: 1n,
	});
	const ref = reference(step);
	const state = {
		authorized: true,
		eligible: true,
		reserved: 50,
		credentialCalls: 0,
		mutateProbe: false,
		wrongTarget: false,
		probes: 0,
	};
	const adapters = () =>
		createHostedReleaseBindings(
			{
				tenant: ctx.tenant,
				store,
				http: remote.http,
				fetchImpl: remote.fetchImpl,
				releases: {
					async get() {
						return view;
					},
					async isEligible() {
						return state.eligible;
					},
				},
				profiles: {
					async access(camp) {
						expect(camp).toBe(target.campId);
						return {
							server: "https://a.example",
							headers: { authorization: "fixture-session" },
						};
					},
				},
				async stage() {
					const filename = member.entry ?? entry;
					const spec: ApplicationSpec = {
						schemaVersion: "hobo.application/v1",
						bindle: target.app,
						version: release.version,
						kind: mismatch
							? "desktop"
							: item.route === "zip"
								? "lambda"
								: "static",
						entry: filename,
						files: [filename],
						arch: mismatch ? "x64" : linux ? "arm64" : "universal",
						platform: mismatch || linux ? "linux" : "portable",
					};
					return {
						ok: true,
						value: {
							binding,
							member,
							application: {
								spec,
								entry: bytes,
								files: new Map([[filename, bytes]]),
							},
						},
					};
				},
				async binding() {
					return state.wrongTarget
						? { ...config, target: { ...target, campId: "other" } }
						: config;
				},
				async authorized(request, operationRef) {
					const allowed =
						state.authorized &&
						request.plan.planDigest === plan.planDigest &&
						operationRef.operationId ===
							reference(
								assignments.find((s) => s.stepId === request.stepId) ?? step,
							).operationId &&
						request.operation === operation;
					return {
						allowed,
						reason: allowed ? "AUTHORIZED" : "REVOKED",
						decisionId: hash("decision"),
					};
				},
				async reservedMinor() {
					return state.reserved;
				},
				credentials: {
					async resolve(locator, scope) {
						if (locator !== "owner://RELEASE" || scope !== "cd-realize:west")
							throw new Error("Unbound credential");
						state.credentialCalls++;
						return {
							token: "scoped-token",
							accessKeyId: "AKIAEXAMPLEKEYID12345",
							secretAccessKey: "test-material",
						};
					},
				},
				async probe(result, http) {
					state.probes++;
					if (state.mutateProbe)
						await http({
							method: "POST",
							url: "https://invalid.example",
							headers: {},
							timeoutMs: 10,
							maxResponseBytes: 1,
						});
					return [
						{
							tenant: ctx.tenant,
							targetId: step.targetId,
							stepId: step.stepId,
							revision: result.observedVersion,
							observedAt: at,
							windowStart: at - 1,
							windowEnd: at,
							numerator: 99,
							denominator: 100,
							unit: step.exposure.unit,
							evidence: "serving",
							source: "fixture-probe",
						},
					];
				},
			},
			plan,
		);
	return {
		remote,
		state,
		ref,
		step,
		adapters,
		five,
		quarter,
		full,
		send: (s: HostedStep) => adapters().provider(s).send(reference(s), ctx),
		provider: () => adapters().provider(step),
		async reopen() {
			await store.close();
			store = open();
		},
	};
}

describe("reviewed hosted release operations", () => {
	it("reopens the durable canary receipt chain after each restart and never repeats a shift", async () => {
		const f = await fixture(cases[2], false, undefined, "matched");
		await expect(f.send(f.quarter)).rejects.toThrow();
		expect(f.remote.calls).toHaveLength(0);
		const writes = ["POST", "POST", "POST"];
		for (const step of [f.five, f.quarter, f.full]) {
			const receipt = await f.send(step);
			await f.reopen();
			expect(await f.send(step)).toBe(receipt);
		}
		expect(f.remote.writes).toEqual(writes);
	});
	it.each(["wrong-lane", "wrong-prior", "placeholder"] as const)(
		"blocks %s before using a prior allocation as the next precondition",
		async (mode) => {
			const f = await fixture(cases[2], false, undefined, mode);
			await f.send(f.five);
			await f.reopen();
			const calls = f.remote.calls.length;
			await expect(f.send(f.quarter)).rejects.toThrow();
			expect(f.remote.calls).toHaveLength(calls);
			expect(f.remote.writes).toEqual(["POST"]);
		},
	);
	it("recovers an asynchronous Netlify draft after restart with only one create and no publish", async () => {
		const draft = { ready: false };
		const f = await fixture(cases[0], false, draft);
		await expect(f.provider().send(f.ref, ctx)).rejects.toThrow();
		await f.reopen();
		expect((await f.provider().observe(f.ref, ctx)).status).toBe("unknown");
		draft.ready = true;
		expect((await f.provider().observe(f.ref, ctx)).status).toBe("accepted");
		expect((await f.adapters().receipt(f.step, ctx))?.remoteReceipt).toBe(
			"preview",
		);
		expect(f.remote.writes).toEqual(["POST"]);
		expect(f.remote.state.updated).toBe(false);
	});
	it.each(cases)(
		"$route dispatches exactly one approved $operation, persists its receipt and probes separately",
		async (item) => {
			const f = await fixture(item);
			const evidence = await f.provider().send(f.ref, ctx);
			expect(evidence).toMatch(/^sha256:/u);
			expect(f.remote.writes).toHaveLength(1);
			expect(f.state.probes).toBe(0);
			await f.reopen();
			const receipt = await f.adapters().receipt(f.step, ctx);
			expect(receipt).toMatchObject({
				operationId: f.ref.operationId,
				provider: f.step.target.provider,
				memberKey: f.step.memberKey,
				plannedId: expect.any(String),
				remoteReceipt: expect.any(String),
				observedVersion: item.observed,
			});
			expect(JSON.stringify(receipt)).not.toMatch(
				/scoped-token|owner:\/\/|test-material/u,
			);
			expect(await f.provider().observe(f.ref, ctx)).toEqual({
				status: "accepted",
				evidenceDigest: evidence,
			});
			expect(await f.provider().send(f.ref, ctx)).toBe(evidence);
			expect(f.remote.writes).toHaveLength(1);
			expect((await f.adapters().observe(f.step, ctx))[0]).toMatchObject({
				revision: item.observed,
				numerator: 99,
				denominator: 100,
			});
			f.state.mutateProbe = true;
			await expect(f.adapters().observe(f.step, ctx)).rejects.toThrow();
			expect(f.remote.writes).toHaveLength(1);
		},
	);
	it.each(cases)(
		"$route refuses an unsupported member before contacting a provider",
		async (item) => {
			const f = await fixture(item, true);
			await expect(f.provider().send(f.ref, ctx)).rejects.toThrow();
			expect(f.remote.calls).toEqual([]);
			expect(f.state.credentialCalls).toBe(0);
		},
	);
	it.each(cases)(
		"$route observes an interrupted request after restart without resending",
		async (item) => {
			const f = await fixture(item);
			f.remote.state.disconnect = true;
			await expect(f.provider().send(f.ref, ctx)).rejects.toThrow();
			expect(f.remote.writes).toHaveLength(1);
			await f.reopen();
			expect((await f.provider().observe(f.ref, ctx)).status).toBe("unknown");
			f.remote.state.offline = false;
			const observed = await f.provider().observe(f.ref, ctx);
			expect(observed.status).toBe("accepted");
			expect((await f.adapters().receipt(f.step, ctx))?.observedVersion).toBe(
				item.observed,
			);
			expect(f.remote.writes).toHaveLength(1);
		},
	);
	it("requires the reviewed actor, tenant, owner binding, operation, budget, current member and signal", async () => {
		const f = await fixture(cases[1]);
		for (const patch of [
			{ authorized: false },
			{ eligible: false },
			{ reserved: 49 },
			{ wrongTarget: true },
		]) {
			const before = { ...f.state };
			Object.assign(f.state, patch);
			await expect(f.provider().send(f.ref, ctx)).rejects.toThrow();
			Object.assign(f.state, before);
		}
		for (const altered of [
			{ tenant: "south" },
			{ signal: AbortSignal.abort() },
			{ now: () => at + 60000 },
		]) {
			await expect(
				f.provider().send(f.ref, { ...ctx, ...altered }),
			).rejects.toThrow();
		}
		await expect(
			f.provider().send({ ...f.ref, operationId: hash("other") }, ctx),
		).rejects.toThrow();
		await expect(
			f
				.adapters()
				.provider({ ...f.step, operation: "adopt" })
				.send(f.ref, ctx),
		).rejects.toThrow();
		expect(f.remote.calls).toEqual([]);
		expect(f.state.credentialCalls).toBe(0);
	});
});
