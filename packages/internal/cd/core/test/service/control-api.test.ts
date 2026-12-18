/* oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions, anti-slop/no-unknown-returns -- SAFETY: tests read controlled JSON envelopes and swap one fake method in place. */
// WP12 read API over the CD ports: every route, query parsing, refusals with
// remediation, feed fall-through, and the SSE stream resuming by Last-Event-ID.
import { create } from "@bufbuild/protobuf";
import { PersistenceUnavailableError } from "@hobo/core";
import { describe, expect, it } from "vitest";
import {
	ArtifactKind,
	FreightManifestRecordSchema,
	FreightRecordSchema,
} from "../../src/_generated/cd_pb.js";
import { CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import type { FeedRequest } from "../../src/ports.js";
import {
	createPlanGeneration,
	planIdentity,
} from "../../src/promotion/release-plan.js";
import { releaseOperationId } from "../../src/reconcile/release-operations.js";
import { releaseRolloutStream } from "../../src/rollout/release-controller.js";
import { CD_API_METRICS, createCdControlApi } from "../../src/service/index.js";
import { get, json, setupApi, text } from "./harness.js";
import { releaseWorld } from "./release-world.js";
import { FREIGHT_ID, RAIL_DIGEST } from "./state.js";

const signal = () => new AbortController().signal;

describe("CD read API — routes", () => {
	it("GET /v1/cd/pipelines/{name}: graph with per-node current Freight and availability", async () => {
		const { api } = setupApi();
		const res = await api.handle(get("/v1/cd/pipelines/shop"), signal());
		expect(res.status).toBe(200);
		expect(res.headers["content-type"]).toMatch(/application\/json/);
		const body = await json(res);
		expect(body.ok).toBe(true);
		expect(body.value.pipeline.name).toBe("shop");
		const [staging, prod] = body.value.nodes;
		expect(staging).toMatchObject({
			name: "staging",
			camps: [{ campId: "stg-1", freightId: FREIGHT_ID, setId: "set-1" }],
		});
		expect(staging.edges).toEqual({ fromSources: ["shop-oci"], fromNodes: [] });
		expect(prod.placement).toBe("eu-fleet");
		expect(prod.camps).toEqual([
			{ campId: "eu-1", freightId: FREIGHT_ID, setId: "set-2" },
		]);
		expect(prod.qualified).toEqual({
			campIds: ["eu-1"],
			freightId: FREIGHT_ID,
		});
		expect(prod.available[0]).toMatchObject({
			freightId: FREIGHT_ID,
			via: ["staging"],
		});
	});

	it("unknown pipeline is a typed not-found with remediation", async () => {
		const { api } = setupApi();
		const res = await api.handle(get("/v1/cd/pipelines/nope"), signal());
		expect(res.status).toBe(404);
		const body = await json(res);
		expect(body.reasons?.[0]).toMatchObject({
			code: "not-found",
			subject: "nope",
		});
		expect(body.reasons?.[0].remediation).not.toBe("");
	});

	it("GET /v1/cd/freight/{id}: timeline across Camps, in time order", async () => {
		const { api } = setupApi();
		const res = await api.handle(
			get(`/v1/cd/freight/${encodeURIComponent(FREIGHT_ID)}`),
			signal(),
		);
		expect(res.status).toBe(200);
		const body = await json(res);
		expect(body.value.freight.alias).toBe("brave-otter");
		const kinds = body.value.timeline.map(
			(e: { kind: string; campId?: string }) => `${e.kind}:${e.campId ?? ""}`,
		);
		expect(kinds).toEqual([
			"recorded:",
			"promotion:stg-1",
			"qualified:stg-1",
			"approved:eu-2",
			"promotion:eu-1",
		]);
		expect(body.value.camps).toEqual(["eu-1", "eu-2", "stg-1"]);
	});

	it("GET /v1/cd/freight/{id} resolves an alias too", async () => {
		const { api, cd } = setupApi();
		(cd.freight as { getByAlias: (a: string) => Promise<unknown> }).getByAlias =
			async (a: string) =>
				a === "brave-otter" ? cd.state.freight[0] : undefined;
		const res = await api.handle(get("/v1/cd/freight/brave-otter"), signal());
		expect(res.status).toBe(200);
	});

	it("projects cross-class custody without returning locators or actor details", async () => {
		const { cd, state, store } = setupApi();
		const base = state.freight[0];
		if (base === undefined) throw new Error("missing Freight fixture");
		const digestOf = (value: string) => `sha256:${value.repeat(64)}`;
		const bundle = digestOf("1");
		const wasm = digestOf("2");
		const image = digestOf("3");
		const pack = digestOf("4");
		const evidence = digestOf("5");
		const replacement = digestOf("6");
		base.manifest = create(FreightManifestRecordSchema, {
			bindle: "shop",
			artifacts: [
				{
					digest: bundle,
					kind: ArtifactKind.FUNCTION_BUNDLE,
					coordinate: "store://private/bundle",
				},
				{ digest: wasm, kind: ArtifactKind.WASM_COMPONENT },
				{
					digest: image,
					kind: ArtifactKind.OCI_IMAGE,
					coordinate: "https://registry.invalid/private/image",
				},
				{
					digest: pack,
					kind: ArtifactKind.PACKAGE,
					mediaType: "application/vnd.hobo.pack-manifest.v1+json",
				},
			],
			provenance: [
				{
					statementDigest: evidence,
					subjectDigests: [bundle],
					signerIdentity: "private-signer",
				},
			],
		});
		const next = create(FreightRecordSchema, {
			freightId: replacement,
			manifest: {
				bindle: "shop",
				labels: { "hobo.cd/replaces-freight": FREIGHT_ID },
			},
		});
		state.freight.push(next);
		cd.freight.list = async (query) =>
			query?.labels?.["hobo.cd/replaces-freight"] === FREIGHT_ID ? [next] : [];
		const artifacts = {
			...cd.artifacts,
			has: async (digest: string) => digest === bundle,
		};
		const api = createCdControlApi({
			cd: { ...cd, artifacts },
			store,
			tenant: "t1",
			now: Date.now,
		});
		const path = `/v1/cd/freight/${FREIGHT_ID}/custody`;
		store.push(CD_STREAMS.artifact(bundle), CD_EVENTS.ArtifactStored, {
			backend: "private-bucket",
		});
		const response = await api.handle(get(path), signal());
		const initial = (await json(response)).value;
		expect(initial.replacementFreightIds).toEqual([replacement]);
		expect(initial.artifacts).toEqual([
			{
				digest: bundle,
				kinds: ["FUNCTION_BUNDLE"],
				disposition: "retained",
				bytesAvailable: true,
				journaled: true,
				provenanceDigests: [evidence],
			},
			...[
				[wasm, ["WASM_COMPONENT"]],
				[image, ["OCI_IMAGE"]],
				[pack, ["PACK", "PACKAGE"]],
				[evidence, ["RELEASE_EVIDENCE"]],
			].map(([digest, kinds]) => ({
				digest,
				kinds,
				disposition: "unavailable",
				bytesAvailable: false,
				journaled: false,
				provenanceDigests: [],
			})),
		]);
		expect(await text(response)).not.toMatch(/private|service:ci/);
		store.push(CD_STREAMS.freight(FREIGHT_ID), CD_EVENTS.FreightRetired, {});
		expect(
			(await json(await api.handle(get(path), signal()))).value.artifacts[0]
				.disposition,
		).toBe("expired");
		store.push(CD_STREAMS.freight(FREIGHT_ID), CD_EVENTS.FreightYanked, {});
		expect(
			(await json(await api.handle(get(path), signal()))).value.artifacts[0]
				.disposition,
		).toBe("withdrawn");
		const successor = await json(
			await api.handle(get(`/v1/cd/freight/${replacement}/custody`), signal()),
		);
		expect(successor.value.replacesFreightId).toBe(FREIGHT_ID);
	});

	it("GET /v1/cd/promotions?camp=: filtered and bounded", async () => {
		const { api } = setupApi();
		const all = await json(
			await api.handle(get("/v1/cd/promotions"), signal()),
		);
		expect(all.value.promotions).toHaveLength(2);
		const one = await json(
			await api.handle(get("/v1/cd/promotions?camp=eu-1"), signal()),
		);
		expect(
			one.value.promotions.map((p: { promotionId: string }) => p.promotionId),
		).toEqual(["prm-2"]);
		expect(one.value.promotions[0].state).toBe("PROMOTION_STATE_VERIFYING");
		const bad = await api.handle(get("/v1/cd/promotions?limit=0"), signal());
		expect(bad.status).toBe(400);
		expect((await json(bad)).reasons?.[0]).toMatchObject({
			code: "query-invalid",
			subject: "limit",
		});
	});

	it("GET /v1/cd/camps/{id}/status: desired Set, last observation and inventory", async () => {
		const { api } = setupApi();
		const body = await json(
			await api.handle(get("/v1/cd/camps/stg-1/status"), signal()),
		);
		expect(body.value).toMatchObject({
			campId: "stg-1",
			current: { setId: "set-1" },
			observation: { status: "RECONCILE_STATUS_CONVERGED", fenceToken: "7" },
			drift: {
				resources: [{ resource: "api", fields: ["image"] }],
				proposedDiff: [{ resource: "api", fields: ["image"] }],
			},
		});
		const missing = await api.handle(
			get("/v1/cd/camps/ghost/status"),
			signal(),
		);
		expect(missing.status).toBe(404);
	});

	it("GET /v1/cd/camps?set=&taint=&condition=", async () => {
		const { api } = setupApi();
		const ids = async (q: string) =>
			(
				await json(await api.handle(get(`/v1/cd/camps${q}`), signal()))
			).value.camps.map(
				(c: { topology: { campId: string } }) => c.topology.campId,
			);
		expect(await ids("")).toEqual(["eu-1", "eu-2", "stg-1"]);
		expect(await ids("?set=eu")).toEqual(["eu-1", "eu-2"]);
		expect(await ids("?taint=NO_PLACE")).toEqual(["eu-2"]);
		expect(await ids("?taint=hobo.cd/unreachable")).toEqual(["eu-2"]);
		expect(await ids("?condition=READY")).toEqual(["eu-1", "stg-1"]);
		expect(await ids("?condition=ready=false")).toEqual(["eu-2"]);
		expect(await ids("?set=eu&condition=READY")).toEqual(["eu-1"]);
		const bad = await api.handle(get("/v1/cd/camps?condition=SHINY"), signal());
		expect(bad.status).toBe(400);
		expect((await json(bad)).reasons?.[0]).toMatchObject({
			code: "query-invalid",
			subject: "condition",
		});
	});

	it("GET /v1/cd/camps/{id}/inventory: declared topology plus observed status", async () => {
		const { api } = setupApi();
		const body = await json(
			await api.handle(get("/v1/cd/camps/eu-2/inventory"), signal()),
		);
		expect(body.value.topology).toMatchObject({
			campId: "eu-2",
			regions: ["eu-west-1"],
		});
		expect(body.value.status.taints[0]).toMatchObject({
			effect: "TAINT_EFFECT_NO_PLACE",
		});
		expect(
			(await api.handle(get("/v1/cd/camps/ghost/inventory"), signal())).status,
		).toBe(404);
	});

	it("GET /v1/cd/placements/{name}/decisions/{id}", async () => {
		const { api } = setupApi();
		const body = await json(
			await api.handle(
				get("/v1/cd/placements/eu-fleet/decisions/pd-1"),
				signal(),
			),
		);
		expect(body.value.decision).toMatchObject({
			decisionId: "pd-1",
			inventoryDigest: "sha256:cccc",
		});
		// A decision must belong to the named placement.
		expect(
			(
				await api.handle(
					get("/v1/cd/placements/other/decisions/pd-1"),
					signal(),
				)
			).status,
		).toBe(404);
	});

	it("GET /v1/cd/fanouts/{id}", async () => {
		const { api } = setupApi();
		const body = await json(
			await api.handle(get("/v1/cd/fanouts/fan-1"), signal()),
		);
		expect(body.value.fanout).toMatchObject({
			state: "FANOUT_STATE_RUNNING",
			deferred: ["eu-2"],
		});
		expect(
			(await api.handle(get("/v1/cd/fanouts/none"), signal())).status,
		).toBe(404);
	});

	it("GET /v1/cd/failovers?state=", async () => {
		const { api } = setupApi();
		const all = await json(await api.handle(get("/v1/cd/failovers"), signal()));
		expect(all.value.failovers).toHaveLength(2);
		const proposed = await json(
			await api.handle(get("/v1/cd/failovers?state=PROPOSED"), signal()),
		);
		expect(
			proposed.value.failovers.map((f: { failoverId: string }) => f.failoverId),
		).toEqual(["fo-1"]);
		const full = await json(
			await api.handle(
				get("/v1/cd/failovers?state=FAILOVER_STATE_COMPLETED"),
				signal(),
			),
		);
		expect(
			full.value.failovers.map((f: { failoverId: string }) => f.failoverId),
		).toEqual(["fo-0"]);
		expect(
			(await api.handle(get("/v1/cd/failovers?state=LOST"), signal())).status,
		).toBe(400);
	});

	it("GET /v1/cd/compliance?camp=&rail=", async () => {
		const { api } = setupApi();
		const camp = await json(
			await api.handle(get("/v1/cd/compliance?camp=eu-1"), signal()),
		);
		expect(camp.value.compliance).toHaveLength(2);
		const rail = await json(
			await api.handle(
				get(
					`/v1/cd/compliance?camp=eu-1&rail=${encodeURIComponent(RAIL_DIGEST)}`,
				),
				signal(),
			),
		);
		expect(rail.value.compliance).toEqual([
			expect.objectContaining({
				candidate: true,
				state: "COMPLIANCE_STATE_COMPLIANT",
			}),
		]);
		const fleet = await json(
			await api.handle(
				get(`/v1/cd/compliance?rail=${encodeURIComponent(RAIL_DIGEST)}`),
				signal(),
			),
		);
		expect(fleet.value.compliance).toHaveLength(1);
		expect(
			(await api.handle(get("/v1/cd/compliance?rail=md5:x"), signal())).status,
		).toBe(400);
	});

	it("GET /v1/cd/ready mirrors service readiness (503 before start)", async () => {
		const { api, service } = setupApi();
		const before = await api.handle(get("/v1/cd/ready"), signal());
		expect(before.status).toBe(503);
		expect((await json(before)).reasons?.[0]).toMatchObject({
			code: "not-ready",
		});
		await service.start();
		const after = await api.handle(get("/v1/cd/ready"), signal());
		expect(after.status).toBe(200);
		expect((await json(after)).value.ok).toBe(true);
		await service.drain(AbortSignal.timeout(500));
	});

	it("sanitizes direct-host readiness failures while preserving check categories", async () => {
		const { cd, store } = setupApi();
		const marker = "synthetic-private-health.invalid";
		const api = createCdControlApi({
			store,
			cd,
			tenant: "t1",
			now: () => 1,
			service: {
				health: () => ({
					ok: false,
					checks: [
						{ name: "store", ok: false, detail: marker },
						{ name: "step:sources", ok: false, detail: marker },
						{ name: "issuer", ok: false, detail: marker },
						{ name: "conductor", ok: false, detail: marker },
						{ name: `reconciler:${marker}`, ok: false, detail: marker },
						{ name: marker, ok: false, detail: marker },
					],
				}),
			},
		});
		const res = await api.handle(get("/v1/cd/ready"), signal());
		expect(res.status).toBe(503);
		const body = await json(res);
		expect(JSON.stringify(body)).not.toContain(marker);
		expect(body.reasons?.map((reason) => reason.subject)).toEqual([
			"store",
			"step:sources",
			"issuer",
			"conductor",
			"reconcilers",
			"dependencies",
		]);
		for (const reason of body.reasons ?? []) {
			expect(reason.code).toBe("not-ready");
			expect(reason.message).toBe("unavailable");
			expect(reason.remediation).toContain("dependency is unhealthy");
		}
	});

	it("sanitizes direct-host healthy checks and remains stable on already grouped checks", async () => {
		const { cd, store } = setupApi();
		const marker = "synthetic-private-health.invalid";
		const api = createCdControlApi({
			store,
			cd,
			tenant: "t1",
			now: () => 1,
			service: {
				health: () => ({
					ok: true,
					checks: [
						{ name: "started", ok: true, detail: marker },
						{ name: "store", ok: true, detail: marker },
						{ name: "step:sources", ok: true, detail: marker },
						{ name: "issuer", ok: true, detail: marker },
						{ name: "reconcilers", ok: true, detail: marker },
						{ name: "dependencies", ok: true, detail: marker },
						{ name: `reconciler:${marker}`, ok: true, detail: marker },
						{ name: marker, ok: true, detail: marker },
					],
				}),
			},
		});
		const res = await api.handle(get("/v1/cd/ready"), signal());
		expect(res.status).toBe(200);
		const body = await json(res);
		expect(JSON.stringify(body)).not.toContain(marker);
		expect(body.value.checks).toEqual([
			{ name: "started", ok: true, detail: "ok" },
			{ name: "store", ok: true, detail: "ok" },
			{ name: "step:sources", ok: true, detail: "ok" },
			{ name: "issuer", ok: true, detail: "ok" },
			{ name: "reconcilers", ok: true, detail: "ok" },
			{ name: "dependencies", ok: true, detail: "ok" },
		]);
	});

	it("returns an actionable readiness refusal when the health provider throws", async () => {
		const { cd, store } = setupApi();
		const api = createCdControlApi({
			store,
			cd,
			tenant: "t1",
			now: () => 1,
			service: {
				health: () => {
					throw new Error("synthetic-private-health.invalid");
				},
			},
		});
		const res = await api.handle(get("/v1/cd/ready"), signal());
		expect(res.status).toBe(503);
		const body = await json(res);
		expect(JSON.stringify(body)).not.toContain(
			"synthetic-private-health.invalid",
		);
		expect(body.reasons?.[0]).toMatchObject({
			code: "not-ready",
			message: "Readiness could not be determined.",
			subject: "service",
		});
		expect(body.reasons?.[0].remediation).toContain("dependency is unhealthy");
	});

	it("does not accept a non-boolean readiness value", async () => {
		const { cd, store } = setupApi();
		const api = createCdControlApi({
			store,
			cd,
			tenant: "t1",
			now: () => 1,
			service: { health: () => JSON.parse('{"ok":"yes","checks":[]}') },
		});
		const res = await api.handle(get("/v1/cd/ready"), signal());
		expect(res.status).toBe(503);
		expect((await json(res)).reasons?.[0]).toMatchObject({
			code: "not-ready",
			subject: "service",
		});
	});

	it.each(["all", "started", "store", "step:sources"])(
		"refuses a healthy report with missing %s gating evidence",
		async (missing) => {
			const { cd, store } = setupApi();
			const required = [
				{ name: "started", ok: true, detail: "fixture" },
				{ name: "store", ok: true, detail: "fixture" },
				{ name: "step:sources", ok: true, detail: "fixture" },
			];
			const api = createCdControlApi({
				store,
				cd,
				tenant: "t1",
				now: () => 1,
				service: {
					health: () => ({
						ok: true,
						checks:
							missing === "all"
								? []
								: required.filter((check) => check.name !== missing),
					}),
				},
			});
			const res = await api.handle(get("/v1/cd/ready"), signal());
			expect(res.status).toBe(503);
			expect((await json(res)).reasons?.[0]).toMatchObject({
				code: "not-ready",
				subject: "service",
			});
		},
	);

	it.each([
		{ name: "started", ok: false, subject: "started" },
		{ name: "store", ok: false, subject: "store" },
		{ name: "step:sources", ok: false, subject: "step:sources" },
		{ name: "reconciler:fixture", ok: false, subject: "reconcilers" },
		{ name: "issuer", ok: false, subject: "issuer" },
		{ name: "conductor", ok: false, subject: "conductor" },
		{ name: "store", ok: "yes", subject: "store" },
		{ name: "step:inventory", ok: "yes", subject: "step:inventory" },
	])(
		"refuses a healthy report with an unhealthy gating or invalid $name check",
		async ({ name, ok, subject }) => {
			const { cd, store } = setupApi();
			const api = createCdControlApi({
				store,
				cd,
				tenant: "t1",
				now: () => 1,
				service: {
					health: () =>
						JSON.parse(
							JSON.stringify({
								ok: true,
								checks: [{ name, ok, detail: "fixture" }],
							}),
						),
				},
			});
			const res = await api.handle(get("/v1/cd/ready"), signal());
			expect(res.status).toBe(503);
			expect((await json(res)).reasons?.[0]).toMatchObject({
				code: "not-ready",
				message: "unavailable",
				subject,
			});
		},
	);

	it("keeps a non-gating step failure visible without blocking readiness", async () => {
		const { cd, store } = setupApi();
		const api = createCdControlApi({
			store,
			cd,
			tenant: "t1",
			now: () => 1,
			service: {
				health: () => ({
					ok: false,
					checks: [
						{ name: "started", ok: true, detail: "fixture" },
						{ name: "store", ok: true, detail: "fixture" },
						{ name: "step:sources", ok: true, detail: "fixture" },
						{ name: "step:inventory", ok: false, detail: "private" },
					],
				}),
			},
		});
		const res = await api.handle(get("/v1/cd/ready"), signal());
		expect(res.status).toBe(200);
		expect((await json(res)).value.checks).toEqual([
			{ name: "started", ok: true, detail: "ok" },
			{ name: "store", ok: true, detail: "ok" },
			{ name: "step:sources", ok: true, detail: "ok" },
			{ name: "step:inventory", ok: false, detail: "unavailable" },
		]);
	});

	it("GET /v1/cd/openapi.json lists every read route", async () => {
		const { api } = setupApi();
		const doc = (await json(
			await api.handle(get("/v1/cd/openapi.json"), signal()),
		)) as unknown as {
			openapi: string;
			paths: Record<string, unknown>;
		};
		expect(doc.openapi).toBe("3.1.0");
		expect(Object.keys(doc.paths).sort()).toEqual(
			[
				"/v1/cd/camps",
				"/v1/cd/camps/{id}/inventory",
				"/v1/cd/camps/{id}/status",
				"/v1/cd/compliance",
				"/v1/cd/failovers",
				"/v1/cd/fanouts/{id}",
				"/v1/cd/freight/{id}",
				"/v1/cd/freight/{id}/custody",
				"/v1/cd/openapi.json",
				"/v1/cd/releases",
				"/v1/cd/releases/{releaseId}",
				"/v1/cd/plans/{planId}",
				"/v1/cd/operations/{operationId}",
				"/v1/cd/pipelines/{name}",
				"/v1/cd/placements/{name}/decisions/{id}",
				"/v1/cd/promotions",
				"/v1/cd/ready",
				"/v1/cd/stream",
			].sort(),
		);
		expect(api.openapi()).toEqual(doc);
	});

	it("read routes refuse mutations with method-not-allowed", async () => {
		const { api } = setupApi();
		const res = await api.handle(
			{
				method: "POST",
				path: "/v1/cd/camps",
				headers: {},
				body: new Uint8Array(),
			},
			signal(),
		);
		expect(res.status).toBe(405);
		expect(res.headers.allow).toBe("GET");
	});

	it("non-read /v1/cd/ paths fall through to the delivery feed unchanged", async () => {
		const { api, cd } = setupApi();
		const req: FeedRequest = {
			method: "POST",
			path: "/v1/cd/leases",
			headers: { authorization: "x" },
			body: new Uint8Array([1]),
		};
		const res = await api.handle(req, signal());
		expect(res.status).toBe(404);
		expect(cd.feedRequests).toEqual([req]);
	});

	it("rejects path parameters with control characters or traversal", async () => {
		const { api } = setupApi();
		expect(
			(await api.handle(get("/v1/cd/fanouts/..%2F..%2Fetc"), signal())).status,
		).toBe(400);
		expect((await api.handle(get("/v1/cd/fanouts/%00"), signal())).status).toBe(
			400,
		);
	});

	it("a journal failure on a read is store-unavailable (503), not a crash", async () => {
		const { api, store } = setupApi();
		store.lose();
		const res = await api.handle(
			get(`/v1/cd/freight/${encodeURIComponent(FREIGHT_ID)}`),
			signal(),
		);
		expect(res.status).toBe(503);
		expect((await json(res)).reasons?.[0]).toMatchObject({
			code: "store-unavailable",
		});
	});

	it.each([
		{
			error: new Error("synthetic-private-provider.invalid"),
			status: 500,
			code: "view-failed",
			message: "The CD view could not be built.",
			remediation: "runbook",
		},
		{
			error: new PersistenceUnavailableError(
				"synthetic-private-provider.invalid",
			),
			status: 503,
			code: "store-unavailable",
			message: "The CD journal is unavailable.",
			remediation: "storage health",
		},
	])(
		"does not expose a provider exception in a $code response",
		async (fixture) => {
			const { api, cd } = setupApi();
			cd.pipelines.get = async () => {
				throw fixture.error;
			};
			const res = await api.handle(get("/v1/cd/pipelines/shop"), signal());
			expect(res.status).toBe(fixture.status);
			const body = await json(res);
			expect(body.reasons?.[0]).toMatchObject({
				code: fixture.code,
				message: fixture.message,
				subject: "pipelines",
			});
			expect(body.reasons?.[0].remediation).toContain(fixture.remediation);
			expect(JSON.stringify(body)).not.toContain(
				"synthetic-private-provider.invalid",
			);
		},
	);

	it("emits request metrics through TelemetrySink", async () => {
		const { api, sink } = setupApi();
		await api.handle(get("/v1/cd/fanouts/fan-1"), signal());
		await new Promise((r) => setTimeout(r, 0));
		expect(
			sink.points.some(
				(p) =>
					p.name === CD_API_METRICS.requests &&
					p.attributes.route === "fanouts" &&
					p.attributes.status === 200,
			),
		).toBe(true);
		expect(sink.points.some((p) => p.name === CD_API_METRICS.requestMs)).toBe(
			true,
		);
	});

	it("keeps a synchronous telemetry failure from breaking a successful response", async () => {
		const { api, sink } = setupApi();
		sink.metrics = () => {
			throw new Error("synthetic-private-exporter.invalid");
		};
		const response = await api.handle(get("/v1/cd/fanouts/fan-1"), signal());
		expect(response.status).toBe(200);
		expect(JSON.stringify(await json(response))).not.toContain(
			"synthetic-private-exporter.invalid",
		);
	});
});

describe("CD read API — SSE /v1/cd/stream", () => {
	function frames(raw: string) {
		return raw
			.split("\n\n")
			.filter((b) => b.includes("data:"))
			.map((b) => {
				const id = /^id: (.*)$/m.exec(b)?.[1];
				const event = /^event: (.*)$/m.exec(b)?.[1];
				const data = /^data: (.*)$/m.exec(b)?.[1];
				return { id, event, data: data ? JSON.parse(data) : undefined };
			});
	}

	it("streams every cd-* journal fact (inventory, fan-out, failover, compliance) with positions as ids", async () => {
		const { api } = setupApi();
		const res = await api.handle(get("/v1/cd/stream"), signal());
		expect(res.status).toBe(200);
		expect(res.headers["content-type"]).toMatch(/text\/event-stream/);
		const f = frames(await text(res)).filter((x) => x.event !== "end");
		expect(f.map((x) => x.event)).toEqual([
			CD_EVENTS.FreightRecorded,
			CD_EVENTS.CampTainted,
			CD_EVENTS.FanoutProgressed,
			CD_EVENTS.FailoverProposed,
			CD_EVENTS.ComplianceObserved,
		]);
		expect(f.map((x) => x.id)).toEqual(["1", "2", "4", "5", "6"]);
		expect(f[2]?.data).toMatchObject({
			position: "4",
			streamId: "cd-fanout-fan-1",
			data: { big: "10" },
		});
	});

	it("resumes after Last-Event-ID: nothing skipped, nothing repeated", async () => {
		const { api, store } = setupApi();
		const res = await api.handle(
			get("/v1/cd/stream", { "last-event-id": "4" }),
			signal(),
		);
		const first = frames(await text(res)).filter((x) => x.event !== "end");
		expect(first.map((x) => x.id)).toEqual(["5", "6"]);
		store.push("cd-fanout-fan-1", CD_EVENTS.FanoutCompleted, {
			fanoutId: "fan-1",
		});
		const again = await api.handle(
			get("/v1/cd/stream", { "last-event-id": "6" }),
			signal(),
		);
		expect(
			frames(await text(again))
				.filter((x) => x.event !== "end")
				.map((x) => x.id),
		).toEqual(["7"]);
	});

	it("?after= works for clients that cannot set headers; the header wins when both are set", async () => {
		const { api } = setupApi();
		const q = frames(
			await text(await api.handle(get("/v1/cd/stream?after=5"), signal())),
		);
		expect(q.filter((x) => x.event !== "end").map((x) => x.id)).toEqual(["6"]);
		const both = frames(
			await text(
				await api.handle(
					get("/v1/cd/stream?after=1", { "last-event-id": "5" }),
					signal(),
				),
			),
		);
		expect(both.filter((x) => x.event !== "end").map((x) => x.id)).toEqual([
			"6",
		]);
	});

	it("filters by ?types=", async () => {
		const { api } = setupApi();
		const f = frames(
			await text(
				await api.handle(
					get(
						`/v1/cd/stream?types=${CD_EVENTS.FailoverProposed},${CD_EVENTS.CampTainted}`,
					),
					signal(),
				),
			),
		);
		expect(f.filter((x) => x.event !== "end").map((x) => x.event)).toEqual([
			CD_EVENTS.CampTainted,
			CD_EVENTS.FailoverProposed,
		]);
	});

	it("delivers facts appended while the stream is open, then ends at its long-poll bound", async () => {
		const { api, store } = setupApi({ streamMaxMs: 80 });
		const res = await api.handle(
			get("/v1/cd/stream", { "last-event-id": "6" }),
			signal(),
		);
		setTimeout(
			() =>
				store.push("cd-failover-fo-1", CD_EVENTS.FailoverStarted, {
					failoverId: "fo-1",
				}),
			20,
		);
		const raw = await text(res);
		const f = frames(raw);
		expect(f[0]).toMatchObject({ id: "7", event: CD_EVENTS.FailoverStarted });
		expect(f.at(-1)).toMatchObject({
			event: "end",
			data: { reason: "long-poll", lastEventId: "7" },
		});
		expect(raw).toContain(": heartbeat");
	});

	it("stops when the client disconnects", async () => {
		const { api } = setupApi({ streamMaxMs: 10_000 });
		const controller = new AbortController();
		const res = await api.handle(get("/v1/cd/stream"), controller.signal);
		setTimeout(() => controller.abort(), 30);
		const started = Date.now();
		await text(res);
		expect(Date.now() - started).toBeLessThan(2_000);
	});

	it("refuses a malformed Last-Event-ID", async () => {
		const { api } = setupApi();
		const res = await api.handle(
			get("/v1/cd/stream", { "last-event-id": "abc" }),
			signal(),
		);
		expect(res.status).toBe(400);
		expect((await json(res)).reasons?.[0]).toMatchObject({
			code: "last-event-id-invalid",
		});
	});

	it("a journal failure mid-stream ends with an error event carrying the reason", async () => {
		const { api, store } = setupApi({ streamMaxMs: 200 });
		const res = await api.handle(
			get("/v1/cd/stream", { "last-event-id": "6" }),
			signal(),
		);
		setTimeout(() => store.lose(), 15);
		const f = frames(await text(res));
		expect(f.at(-1)).toMatchObject({
			event: "error",
			data: { code: "store-unavailable" },
		});
	});

	it("does not expose a journal exception in a streaming error frame", async () => {
		const { api, store } = setupApi();
		const readAll = store.readAll.bind(store);
		store.readAll = async function* (options) {
			yield* readAll(options);
			throw new PersistenceUnavailableError(
				"synthetic-private-journal.invalid",
			);
		};
		const res = await api.handle(
			get("/v1/cd/stream", { "last-event-id": "4" }),
			signal(),
		);
		expect(res.status).toBe(200);
		const raw = await text(res);
		expect(raw).not.toContain("synthetic-private-journal.invalid");
		const streamed = frames(raw);
		expect(streamed[0]?.id).toBe("5");
		const frame = streamed.at(-1);
		expect(frame).toMatchObject({
			event: "error",
			data: {
				code: "store-unavailable",
				message: "The CD journal is unavailable.",
				lastEventId: "6",
			},
		});
		expect(frame?.data.remediation).toContain("storage health");
	});
});

describe("scoped application releases", () => {
	it.each(["approve", "reject"] as const)(
		"projects a proposal through %s without exposing private inputs",
		async (verb) => {
			const { api, prepare, ctx, store, accessState } = releaseWorld();
			const { plan, id, targetId } = await prepare();
			const { planDigest } = plan;
			const stream = `cd-release-controller-${planDigest}`;
			const proposal = (action: string) => ({
				plan,
				planDigest,
				releaseId: id,
				operationId: releaseOperationId({
					plan,
					targetId,
					stepId: "publish",
					action,
				}),
				requestDigest: targetId,
				internal: "private-evidence",
			});
			const read = () =>
				api.handle(get(`/v1/cd/plans/${planDigest}`), signal());
			const release = () => api.handle(get(`/v1/cd/releases/${id}`), signal());
			const proposer = {
				tenant: ctx.tenant,
				actor: ctx.principal,
				expectedSeq: 0,
			};
			await store.append(
				"unrelated",
				[{ type: "release.PlanProposed", data: proposal("propose") }],
				proposer,
			);
			expect((await read()).status).toBe(404);
			await store.append(
				stream,
				[{ type: "release.PlanProposed", data: proposal("propose") }],
				proposer,
			);
			for (const request of [read, release]) {
				const projected = await json(await request());
				expect(projected.value).toMatchObject({
					pendingApprovals: 1,
					nextActions: ["approve"],
					desired: [{ targetId }],
				});
				expect(projected.value.timeline.at(-1)).toMatchObject({
					type: "release.PlanProposed",
					planId: planDigest,
				});
				expect(JSON.stringify(projected)).not.toMatch(
					/private-|actor|requestDigest|secretVersion|internal/u,
				);
			}
			accessState.apps = ["unrelated"];
			expect((await read()).status).toBe(404);
			accessState.apps = ["shop"];
			const type =
				verb === "approve" ? "release.PlanApproved" : "release.PlanRejected";
			await store.append(stream, [{ type, data: proposal(verb) }], {
				tenant: ctx.tenant,
				expectedSeq: 1,
				actor: { kind: "user", id: "private-reviewer" },
			});
			const decided = await json(await read());
			expect(decided.value).toMatchObject({
				pendingApprovals: 0,
				nextActions: verb === "approve" ? ["execute"] : [],
				reasons: [verb === "approve" ? "INSUFFICIENT_EVIDENCE" : "DENIED"],
			});
			expect(decided.value.timeline.at(-1)).toMatchObject({
				type,
				planId: planDigest,
			});
			expect(JSON.stringify(decided)).not.toMatch(
				/private-|actor|requestDigest|secretVersion|internal/u,
			);
			await createPlanGeneration(store, ctx.tenant, "shop").claim(plan, ctx);
			const latest = await json(await release());
			expect(latest.value.desired).toHaveLength(verb === "approve" ? 1 : 0);
			expect(latest.value.timeline.at(-1).type).toBe(
				verb === "approve" ? "release.PlanAccepted" : type,
			);
		},
	);
	it("ignores altered proposals, independent-looking self decisions and operations without acceptance", async () => {
		const { api, prepare, ctx, store } = releaseWorld();
		const { plan, id, targetId } = await prepare();
		const { planDigest } = plan;
		const stream = `cd-release-controller-${planDigest}`;
		const operation = (action: string) =>
			releaseOperationId({ plan, targetId, stepId: "publish", action });
		const proposal = {
			plan,
			planDigest,
			releaseId: id,
			operationId: operation("propose"),
			requestDigest: targetId,
		};
		const read = () => api.handle(get(`/v1/cd/plans/${planDigest}`), signal());
		await store.append(
			stream,
			[{ type: "release.PlanProposed", data: proposal }],
			{ tenant: ctx.tenant, actor: ctx.principal, expectedSeq: 0 },
		);
		await store.append(
			stream,
			[
				{
					type: "release.PlanApproved",
					data: { ...proposal, operationId: operation("approve") },
				},
			],
			{
				tenant: ctx.tenant,
				actor: {
					kind: "user",
					id: "private-reviewer",
					delegatedBy: ctx.principal,
				},
				expectedSeq: 1,
			},
		);
		const operationId = operation("deploy");
		await store.append(
			`cd-operation-${operationId}`,
			[
				{
					type: "release.OperationIntent",
					data: {
						targetId,
						operationId,
						planDigest,
						approvedGeneration: 0,
						stepId: "publish",
						action: "deploy",
						fence: "1",
						requestDigest: targetId,
					},
				},
			],
			{ tenant: ctx.tenant, actor: ctx.principal, expectedSeq: 0 },
		);
		expect(
			(await api.handle(get(`/v1/cd/operations/${operationId}`), signal()))
				.status,
		).toBe(404);
		const pending = await json(await read());
		expect(pending.value.timeline.at(-1).type).toBe("release.PlanProposed");
		for (const data of [
			{ ...proposal, operationId: targetId },
			{ ...proposal, plan: { ...plan, tenant: "foreign" } },
			{ ...proposal, plan: { ...plan, generation: 1 } },
		]) {
			const isolated = releaseWorld();
			await isolated.add("3.1.0");
			await isolated.store.append(
				stream,
				[{ type: "release.PlanProposed", data }],
				{ tenant: ctx.tenant, actor: ctx.principal, expectedSeq: 0 },
			);
			expect(
				(await isolated.api.handle(get(`/v1/cd/plans/${planDigest}`), signal()))
					.status,
			).toBe(404);
		}
	});

	it("projects step progress, pause and terminal health against the accepted operation without raw evidence", async () => {
		const { api, deploy, store, ctx, accessState } = releaseWorld();
		const { plan, planId, releaseId, operationId, targetId } = await deploy();
		const stream = releaseRolloutStream(plan);
		const options = { tenant: ctx.tenant, actor: ctx.principal };
		const event = (status: string) => ({
			type: "release.StepObserved",
			data: {
				planDigest: planId,
				stepId: "publish",
				startedAt: ctx.now(),
				status,
				privateNote: "private-proof",
			},
		});
		const control = (paused: boolean) => ({
			type: "release.ControlChanged",
			data: { planDigest: planId, paused },
		});
		const read = async (path = `plans/${planId}`) =>
			(await json(await api.handle(get(`/v1/cd/${path}`), signal()))).value;
		await store.append("foreign-stream", [event("READY")], {
			...options,
			expectedSeq: 0,
		});
		expect((await read()).desired[0]).not.toHaveProperty("rolloutStatus");
		accessState.healthy = true;
		await store.append(stream, [event("PENDING")], {
			...options,
			expectedSeq: 0,
		});
		expect(await read()).toMatchObject({
			health: "unknown",
			desired: [{ rolloutStatus: "PENDING", operationId }],
		});
		await store.append(stream, [control(true)], { ...options, expectedSeq: 1 });
		expect((await read()).desired[0].rolloutStatus).toBe("PAUSED");
		await store.append(
			stream,
			[control(false), event("HEALTH_BREACH"), event("READY")],
			{ ...options, expectedSeq: 2 },
		);
		for (const path of [
			`releases/${releaseId}`,
			`plans/${planId}`,
			`operations/${operationId}`,
		]) {
			const view = await read(path);
			expect(view).toMatchObject({
				health: "unhealthy",
				desired: [
					{
						stepId: "publish",
						targetId,
						operationId,
						rolloutStatus: "HEALTH_BREACH",
					},
				],
			});
			expect(view.timeline.at(-1)).toMatchObject({
				type: "release.StepObserved",
				operationId,
				planId,
				releaseId,
			});
			expect(view.timeline).toHaveLength(8);
			expect(view.nextActions).not.toContain("execute");
			expect(JSON.stringify(view)).not.toMatch(
				/private-|startedAt|configDigest/,
			);
		}
		const { planDigest: priorId, ...previous } = plan;
		const next = { ...previous, generation: previous.generation + 1 };
		const replacement = { ...next, planDigest: planIdentity(next) };
		await createPlanGeneration(store, ctx.tenant, "shop").claim(
			replacement,
			ctx,
		);
		const release = await read(`releases/${releaseId}`);
		expect(release.desired).toHaveLength(1);
		expect(release.desired[0]).not.toHaveProperty("rolloutStatus");
		expect((await read(`plans/${priorId}`)).health).toBe("unhealthy");
	});

	it("keeps distinct preflight holds on two steps sharing a target without inventing an operation", async () => {
		const { api, prepare, store, ctx } = releaseWorld();
		const {
			plan: { planDigest: oldId, ...single },
			targetId,
		} = await prepare();
		const first = single.assignments[0];
		if (!first) throw new Error("Missing fixture assignment");
		const next = { ...first, stepId: "verify", dependencyIds: ["publish"] };
		const graph = {
			...single,
			assignments: [first, next],
			stepOrder: ["publish", "verify"],
			projectedMinor: single.projectedMinor * 2,
		};
		const plan = { ...graph, planDigest: planIdentity(graph) };
		expect(plan.planDigest).not.toBe(oldId);
		await createPlanGeneration(store, ctx.tenant, "shop").claim(plan, ctx);
		const data = { planDigest: plan.planDigest, startedAt: 0 };
		await store.append(
			releaseRolloutStream(plan),
			[
				{
					type: "release.StepObserved",
					data: { ...data, stepId: "publish", status: "POLICY" },
				},
				{
					type: "release.StepObserved",
					data: { ...data, stepId: "verify", status: "DEPENDENCY" },
				},
			],
			{ tenant: ctx.tenant, actor: ctx.principal, expectedSeq: 0 },
		);
		const view = (
			await json(
				await api.handle(get(`/v1/cd/plans/${plan.planDigest}`), signal()),
			)
		).value;
		expect(view.desired).toMatchObject([
			{ targetId, stepId: "publish", rolloutStatus: "POLICY" },
			{ targetId, stepId: "verify", rolloutStatus: "DEPENDENCY" },
		]);
		expect(JSON.stringify(view)).not.toContain("operationId");
	});

	it("accepts readiness only for a matching step with a confirmed provider operation", async () => {
		for (const patch of [
			{},
			{ stepId: "other" },
			{ status: "private-code" },
			{ targetId: "foreign" },
			{ operationId: "other" },
			{ startedAt: 0 },
			{ status: "PAUSED" },
		]) {
			for (const uncertain of [true, false]) {
				const { api, deploy, store, ctx } = releaseWorld();
				const { plan, planId } = await deploy(uncertain);
				const data = {
					planDigest: planId,
					stepId: "publish",
					startedAt: ctx.now(),
					status: "READY",
					...patch,
				};
				await store.append(
					releaseRolloutStream(plan),
					[{ type: "release.StepObserved", data }],
					{ tenant: ctx.tenant, actor: ctx.principal, expectedSeq: 0 },
				);
				const view = (
					await json(await api.handle(get(`/v1/cd/plans/${planId}`), signal()))
				).value;
				expect(view.desired[0].rolloutStatus).toBe(
					!uncertain && !Object.keys(patch).length ? "READY" : undefined,
				);
			}
		}
	});

	it("binds reviewed plan and operation identities and redacts private evidence", async () => {
		const { api, deploy, store } = releaseWorld();
		const ids = await deploy();
		expect(
			store.log.find((e) => e.event.type === "release.PlanAccepted")?.event
				.data,
		).toMatchObject({
			releaseId: ids.releaseId,
			planDigest: ids.planId,
			generation: 1,
			plan: { planDigest: ids.planId },
		});
		expect(
			store.log.find((e) => e.event.type === "release.OperationIntent")?.event
				.data,
		).toMatchObject({
			planDigest: ids.planId,
			targetId: ids.targetId,
			operationId: ids.operationId,
			stepId: "publish",
			action: "deploy",
			approvedGeneration: 0,
		});
		for (const path of [
			`releases/${ids.releaseId}`,
			`plans/${ids.planId}`,
			`operations/${ids.operationId}`,
		]) {
			const result = await api.handle(get(`/v1/cd/${path}`), signal());
			expect(result.status).toBe(200);
			const body = await json(result);
			expect(body.value).toMatchObject({
				v: 1,
				releaseId: ids.releaseId,
				assurance: "identical-bytes",
				app: "shop",
				version: "3.1.0",
				health: "unknown",
				observed: {
					targetId: ids.targetId,
					currentVersion: "3.1.0",
					previousVersion: "3.0.0",
					exposure: { unit: "assignments", numerator: 1, denominator: 1 },
				},
				desired: [
					{
						targetId: ids.targetId,
						unit: "assignments",
						percent: 100,
						predecessorId: "3.0.0",
						dependencyIds: [],
					},
				],
				reasons: ["APPROVAL_REQUIRED"],
			});
			expect(
				body.value.timeline.map((item: { type: string }) => item.type),
			).toEqual([
				CD_EVENTS.ReleaseRecorded,
				"release.PlanAccepted",
				"release.OperationIntent",
				"release.OperationAccepted",
			]);
			expect(JSON.stringify(body)).not.toMatch(
				/private-|secretVersion|recordedBy|requestDigest|actor/u,
			);
		}
	});

	it("exposes independently verified health only for the reviewed revision and step", async () => {
		const { api, deploy, accessState } = releaseWorld();
		const { planId } = await deploy();
		const read = () => api.handle(get(`/v1/cd/plans/${planId}`), signal());
		accessState.healthy = true;
		expect((await json(await read())).value.health).toBe("healthy");
		accessState.wrongRevision = true;
		expect((await json(await read())).value.health).toBe("unknown");
		accessState.allowed = false;
		expect((await read()).status).toBe(401);
	});

	it("never advertises retry on an uncertain outcome", async () => {
		const { api, deploy } = releaseWorld();
		const { operationId } = await deploy(true);
		const body = await json(
			await api.handle(get(`/v1/cd/operations/${operationId}`), signal()),
		);
		expect(body.value).toMatchObject({
			state: "uncertain",
			nextActions: ["resolve-uncertain"],
		});
		expect(body.value.reasons).toContain("UNKNOWN_OUTCOME");
	});

	it("pages through 201 equal-time records despite insertion and refuses foreign or malformed cursors", async () => {
		const { api, add, accessState } = releaseWorld();
		const ids = [];
		for (let i = 0; i < 201; i++)
			ids.push((await add(`v${i}`, "shop", i % 2 === 1)).id);
		await add("private", "hidden");
		const page = async (query: string) =>
			json(await api.handle(get(`/v1/cd/releases${query}`), signal()));
		let { value } = await page("?app=shop");
		const cursor = value.nextCursor;
		expect(value.items).toHaveLength(50);
		expect((await page("?limit=200")).value.items).toHaveLength(200);
		await add("v-extra");
		const found = [];
		for (let round = 0; round < 5; round++) {
			found.push(
				...value.items.map((item: { releaseId: string }) => item.releaseId),
			);
			if (!value.nextCursor) break;
			value = (await page(`?app=shop&cursor=${value.nextCursor}`)).value;
		}
		expect(found).toEqual(ids.sort());
		expect(value.nextCursor).toBeUndefined();
		for (const q of [
			"?limit=0",
			"?limit=201",
			"?limit=1&limit=2",
			"?cursor=oops",
			"?cursor=",
			`?cursor=${cursor}`,
			`?app=shop&cursor=${cursor}x`,
			"?tenant=other",
		]) {
			expect(
				(await api.handle(get(`/v1/cd/releases${q}`), signal())).status,
			).toBe(400);
		}
		accessState.principal = "different";
		expect(
			(
				await api.handle(
					get(`/v1/cd/releases?app=shop&cursor=${cursor}`),
					signal(),
				)
			).status,
		).toBe(400);
	});

	it("makes invisible IDs indistinguishable and refuses writes without mutating the journal", async () => {
		const { api, add, deploy, accessState, store } = releaseWorld();
		const hidden = await add("v1", "hidden");
		const ids = await deploy();
		const count = store.log.length;
		const read = async (id: string) =>
			api.handle(get(`/v1/cd/releases/${id}`), signal());
		const absent = await read(`sha256:${"b".repeat(64)}`);
		expect(absent.status).toBe(404);
		expect(await text(await read(hidden.id))).toEqual(await text(absent));
		for (const path of [
			"releases",
			`releases/${ids.releaseId}`,
			`plans/${ids.planId}`,
			`operations/${ids.operationId}`,
		]) {
			for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
				const response = await api.handle(
					{ ...get(`/v1/cd/${path}`), method },
					signal(),
				);
				expect(response.status).toBe(405);
				expect(response.headers.allow).toBe("GET");
			}
		}
		accessState.apps = ["hidden"];
		expect(
			(await api.handle(get(`/v1/cd/operations/${ids.operationId}`), signal()))
				.status,
		).toBe(404);
		accessState.tenant = "foreign";
		expect((await read(ids.releaseId)).status).toBe(401);
		expect(store.log).toHaveLength(count);
	});

	it("resumes 80 of 100 scoped facts exactly once and surfaces explicit compaction gaps", async () => {
		const { api, add, store, accessState } = releaseWorld();
		for (let i = 0; i < 75; i++) await add(`v${i}`);
		const url = "/v1/cd/stream?scope=releases";
		const controller = new AbortController();
		const res = await api.handle(get(url), controller.signal);
		if (res.body instanceof Uint8Array) throw new Error("Stream expected");
		const seen: string[] = [];
		for await (const bytes of res.body) {
			const id = /^id: (\d+)$/mu.exec(new TextDecoder().decode(bytes))?.[1];
			if (id) seen.push(id);
			if (seen.length === 7) for (let i = 75; i < 100; i++) await add(`v${i}`);
			if (seen.length === 20) {
				controller.abort();
				break;
			}
		}
		const resume = () =>
			api.handle(get(url, { "last-event-id": "20" }), signal());
		const raw = await text(await resume());
		expect(raw).not.toMatch(/private-|recordedBy|secretVersion/u);
		const remaining = [...raw.matchAll(/^id: (\d+)$/gmu)].map((m) => m[1]);
		expect(remaining).toHaveLength(80);
		expect([...seen, ...remaining]).toEqual(
			Array.from({ length: 100 }, (_, i) => String(i + 1)),
		);
		expect(
			await text(await api.handle(get("/v1/cd/stream"), signal())),
		).not.toContain("release.Recorded");
		accessState.apps = ["hidden"];
		expect((await resume()).status).toBe(400);
		accessState.apps = ["shop"];
		accessState.through = store.log[24]?.position;
		const gap = await text(await resume());
		expect(gap).toContain("event: gap");
		expect(gap).toContain("/v1/cd/releases?limit=50");
		expect(gap).not.toContain("event: release.");
	});
});
