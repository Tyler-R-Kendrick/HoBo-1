import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CdContext } from "@hobo/cd-core";
import { createArtifactStore, sha256Digest } from "@hobo/cd-core/artifacts";
import { parseRelease } from "@hobo/cd-core/freight";
import {
	fileIndexDigest,
	normalizeApplicationRelease,
} from "@hobo/cd-core/ingest";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { readApplication } from "../src/cd-application.js";
import { installMachine } from "../src/cd-machine.js";
import { readState } from "../src/cd-machine-files.js";
import {
	dispatchHostedCommand,
	type HostedBinding,
	type HostedStep,
} from "../src/cd-release-host-adapters.js";
import { hostedConfigurationDigest } from "../src/cd-release-hosts.js";
import { createDurableHostingMutationJournal } from "../src/hosting-mutation-journal.js";
import { createDurableHostingMutationScope } from "../src/hosting-mutation-scope.js";
import { previewFixture } from "./support/preview-release-fixture.js";
import { cases, routes, selection } from "./support/release-host-fixtures.js";

const hash = (s: string) => sha256Digest(Buffer.from(s));
const now = () => Date.parse("2026-11-12T00:00:00Z");
const ctx: CdContext = {
	tenant: "north",
	principal: { kind: "service", id: "release-controller" },
	now,
};
const alias = "https://checkout.netlify.app";
function webStep(
	binding: HostedBinding,
	operation: HostedStep["operation"],
	before: string,
): HostedStep {
	return {
		target: binding.target,
		targetId: hash(binding.target.resourceId),
		stepId: "website",
		operation,
		memberKey: binding.memberKey,
		exposure: { unit: "requests", percent: 100 },
		assurance:
			binding.provider === "vercel" ? "provider-revision" : "identical-bytes",
		approvalScope: "release.production",
		recovery: "restore",
		mediaType: "application/json",
		runtime: "portable",
		predecessorId: before,
		stateVersion: before,
		dependencyIds: [],
		costMinor: 20,
		configDigest: hostedConfigurationDigest(binding),
		secretVersionDigests: [hash("owner")],
		evidenceDigests: [hash("proof")],
		policyVersion: hash("policy"),
		compatibilityDigest: hash("compatibility"),
		capabilityRevision: "1",
	};
}
function netlify() {
	const inventory = new Map<string, ReadonlyMap<string, Uint8Array>>();
	const published = new Set(["stable"]);
	const writes: string[] = [];
	const state = {
		active: "stable",
		lost: false,
		offline: false,
		foreign: false,
		failed: false,
	};
	const describe = (id: string) => ({
		id,
		site_id: "store",
		state: "ready",
		locked: false,
		draft: !published.has(id),
		deploy_ssl_url: `https://${id}--checkout.netlify.app`,
		required: [],
	});
	const fetchImpl: typeof fetch = async (input, init) => {
		const req = new Request(input, init);
		const url = new URL(req.url);
		if (state.offline) throw new Error("transport lost");
		const path = url.pathname;
		if (url.hostname !== "api.netlify.com") {
			if (req.headers.has("authorization") || req.method !== "GET")
				throw new Error("forbidden request");
			if (path === "/healthz")
				return new Response(null, { status: state.failed ? 503 : 200 });
			const id =
				url.origin === alias ? state.active : url.hostname.split("--")[0];
			const file = id && inventory.get(id)?.get(path.slice(1));
			return file
				? new Response(Uint8Array.from(file))
				: new Response(null, { status: 404 });
		}
		if (req.headers.get("authorization") !== "Bearer scoped-token")
			throw new Error("scope");
		if (path.endsWith("/sites/store"))
			return Response.json({
				id: "store",
				account_id: state.foreign ? "foreign" : "north",
				name: "checkout",
				ssl_url: alias,
				published_deploy: describe(state.active),
				build_settings: {},
			});
		const id = path.split("/deploys/")[1]?.split("/")[0];
		const files = id && inventory.get(id);
		if (!id || !files) throw new Error("unapproved deployment");
		if (req.method === "POST" && path.endsWith("/restore")) {
			writes.push(id);
			state.active = id;
			published.add(id);
			if (state.lost) {
				state.lost = false;
				state.offline = true;
				throw new Error("lost acceptance");
			}
			return Response.json(describe(id));
		}
		if (req.method !== "GET") throw new Error("unexpected mutation");
		if (path.endsWith("/files"))
			return Response.json(
				[...files].map(([name, bytes]) => ({
					path: `/${name}`,
					size: bytes.byteLength,
					sha: createHash("sha1").update(bytes).digest("hex"),
					deploy_id: id,
				})),
			);
		return Response.json(describe(id));
	};
	return { fetchImpl, state, writes, inventory };
}

describe("two web destinations on a loopback machine and fixture provider transports", () => {
	it("rechecks retained binary content, reconciles lost acceptance, and restores only the affected target in three cycles", async ({
		onTestFinished,
	}) => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "two-web-")));
		const open = () =>
			createRuntimeLocalEventStore({
				dataDir: root,
				clock: createManualClock(new Date(now()).toISOString()),
			});
		let store = open();
		const owner = "north/shop";
		const machine = () => readState(join(root, "active.json"), owner);
		const server = createServer(async (req, res) => {
			try {
				const { active } = await machine();
				const path = req.url?.slice(1);
				if (!active || !path || req.headers["accept-encoding"] !== "identity")
					return res.writeHead(404).end();
				res.setHeader("x-hobo-freight", active.freight);
				if (path === "healthz") return res.writeHead(200).end();
				if (!active.files?.some((f) => f.path === path))
					return res.writeHead(404).end();
				return res.end(await readFile(join(dirname(active.entry), path)));
			} catch {
				return res.writeHead(500).end();
			}
		});
		onTestFinished(async () => {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await store.close();
			await rm(root, { recursive: true, force: true });
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = z
			.object({ port: z.number().int().positive() })
			.parse(server.address());
		const origin = `http://127.0.0.1:${address.port}`;
		const remote = netlify();
		const prep = async (id: string, version: number) => {
			const files = new Map([
				["index.html", Buffer.from(`hello ${id}`)],
				["assets/p.png", Buffer.from([0, 255, version, 0, 120])],
			]);
			const parsed = parseRelease(
				JSON.stringify({
					v: 1,
					app: "shop",
					version: `2.${version}.0`,
					members: [
						{
							key: "frontend",
							type: "static",
							os: "portable",
							arch: "universal",
							entry: "index.html",
							content: fileIndexDigest(files),
						},
					],
				}),
			);
			if (!parsed.ok) throw new Error("invalid publish");
			const member = parsed.value.members[0];
			if (!member) throw new Error("missing application");
			const artifacts = createArtifactStore(
				{ backend: "memory" },
				{ store, tenant: ctx.tenant, now },
			);
			const result = await normalizeApplicationRelease(
				{
					release: parsed.value,
					memberKey: member.key,
					payload: { kind: "directory", files },
				},
				{ artifacts, tenant: ctx.tenant },
				ctx,
			);
			if (!result.ok) throw new Error("unverified output");
			const bundle = await readApplication(result.value.manifest, artifacts);
			remote.inventory.set(id, bundle.files);
			return {
				id,
				member,
				bundle,
				freight: result.value.freightId,
				releaseId: result.value.releaseId,
			};
		};
		type Web = Awaited<ReturnType<typeof prep>>;
		let fence = 0n;
		const activate = async (web: Web) =>
			installMachine(
				{ root, type: "machine" },
				{
					owner,
					app: web.bundle,
					freight: web.freight,
					fence: ++fence,
					write: true,
					signal: new AbortController().signal,
				},
			);
		const stable = await prep("stable", 3);
		expect(await activate(stable)).toBe(true);
		const vercel = routes(cases[1]);
		function ports() {
			const scope = {
				store,
				tenantId: ctx.tenant,
				actor: ctx.principal,
				fenceToken: fence,
				nowMs: now,
			};
			return {
				http: vercel.http,
				fetchImpl: remote.fetchImpl,
				credentials: {
					async resolve(ref: string, scope: string) {
						if (ref !== "owner://RELEASE" || scope !== "cd-realize:west")
							throw new Error("foreign owner");
						return { token: "scoped-token" };
					},
				},
				mutationJournal: createDurableHostingMutationJournal(scope),
				mutationScope: createDurableHostingMutationScope(scope),
				authorized: async () => true,
			};
		}
		const publish = (web: Web, prior: string, observe = false) => {
			const config = selection("netlify");
			if (config.provider !== "netlify")
				throw new Error("missing test binding");
			const binding = { ...config, deployId: web.id };
			const step = webStep(
				binding,
				web === stable ? "restore" : "publish",
				prior,
			);
			return dispatchHostedCommand(
				{
					binding,
					step,
					member: web.member,
					application: web.bundle,
					operationId: hash(web.releaseId + prior),
					observe,
				},
				ports(),
				ctx,
			);
		};
		const get = async (path: string, hosted: boolean) => {
			const url = `${hosted ? alias : origin}/${path}`;
			const request = { headers: { "accept-encoding": "identity" } };
			return hosted ? remote.fetchImpl(url, request) : fetch(url, request);
		};
		for (const cycle of [1, 2, 3]) {
			const candidate = await prep(`next${cycle}`, cycle + 3);
			remote.state.foreign = true;
			await expect(publish(candidate, "stable")).rejects.toThrow();
			remote.state.foreign = false;
			await expect(publish(candidate, "moved")).rejects.toThrow();
			expect(remote.writes).toHaveLength((cycle - 1) * 2);
			expect(await activate(candidate)).toBe(true);
			if (cycle === 2) {
				remote.state.lost = true;
				await expect(publish(candidate, "stable")).rejects.toThrow();
				await store.close();
				store = open();
				remote.state.offline = false;
			}
			expect(
				(await publish(candidate, "stable", cycle === 2)).observedVersion,
			).toBe(candidate.id);
			expect(remote.state.active).toBe(candidate.id);
			for (const hosted of [false, true]) {
				for (const [path, bytes] of candidate.bundle.files) {
					const response = await get(path, hosted);
					expect(response.status).toBe(200);
					expect(
						sha256Digest(new Uint8Array(await response.arrayBuffer())),
					).toBe(sha256Digest(bytes));
				}
			}
			remote.state.failed = true;
			const local = await get("healthz", false);
			const hosted = await get("healthz", true);
			expect([local.status, hosted.status]).toEqual([200, 503]);
			expect(local.headers.get("x-hobo-freight")).toBe(candidate.freight);
			expect((await publish(stable, candidate.id)).observedVersion).toBe(
				"stable",
			);
			remote.state.failed = false;
			expect((await get("healthz", true)).status).toBe(200);
			expect((await machine()).active?.freight).toBe(candidate.freight);
			expect(await activate(stable)).toBe(true);
			expect(remote.writes).toHaveLength(cycle * 2);
		}
		const binding = selection("vercel");
		const step = webStep(binding, "promote", "dpl_old");
		function revision(id: string) {
			const parsed = parseRelease(
				JSON.stringify({
					v: 1,
					app: "shop",
					version: "2.4.0",
					members: [
						{
							key: step.memberKey,
							type: "staged",
							os: "portable",
							arch: "universal",
							entry: "",
							revision: {
								provider: "vercel",
								account: step.target.account,
								project: step.target.project,
								id,
							},
						},
					],
				}),
			);
			const member = parsed.ok && parsed.value.members[0];
			if (!member) throw new Error("missing immutable revision");
			return member;
		}
		const promote = {
			step,
			binding,
			member: revision("dpl_next"),
			operationId: hash("assign"),
		};
		const rollback = {
			binding,
			step: webStep(binding, "restore", "dpl_next"),
			member: revision("dpl_old"),
			operationId: hash("restore"),
			observe: false,
		};
		const restore = () => dispatchHostedCommand(rollback, ports(), ctx);
		const observe = () =>
			dispatchHostedCommand({ ...promote, observe: true }, ports(), ctx);
		vercel.state.disconnect = true;
		await expect(
			dispatchHostedCommand({ ...promote, observe: false }, ports(), ctx),
		).rejects.toThrow();
		await store.close();
		store = open();
		await expect(observe()).rejects.toThrow();
		vercel.state.disconnect = false;
		vercel.state.offline = false;
		await expect(restore()).rejects.toThrow("in-flight or uncertain");
		await expect(observe()).resolves.toMatchObject({
			observedVersion: "dpl_next",
		});
		await store.close();
		store = open();
		await expect(observe()).resolves.toMatchObject({
			observedVersion: "dpl_next",
		});
		expect(vercel.writes).toEqual(["POST"]);
		await expect(restore()).resolves.toMatchObject({
			observedVersion: "dpl_old",
		});
		expect(vercel.writes).toEqual(["POST", "POST"]);
	}, 30000);
	it("expires isolated content in two passes despite a lost response", async ({
		onTestFinished,
	}) => {
		const preview = await previewFixture();
		onTestFinished(preview.close);
		const initial = await preview.event("opened")();
		expect(initial.data.health).toBe("healthy");
		preview.state.now += 60001;
		preview.state.lose = "hosting.PreviewRetired";
		await preview.sweep();
		await preview.sweep();
		expect(await preview.sweep()).toEqual([]);
		expect(await preview.count("hosting.PreviewRetired")).toBe(1);
		expect((await preview.asset(String(initial.data.url))).status).not.toBe(
			200,
		);
	});
});
