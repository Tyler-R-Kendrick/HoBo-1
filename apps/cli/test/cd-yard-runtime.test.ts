import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { camp } from "@hobo/camps";
import {
	type CampId,
	CD_DEFAULTS,
	FreightApprovedRecordSchema,
	PlacementDecisionRecordSchema,
	PromotionState,
	ReconcileStatus,
} from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { junction } from "@hobo/junctions";
import { defineStation, registerProviderYard } from "@hobo/yards";
import { yard } from "@hobo/yards/catalog";
import * as Layer from "effect/Layer";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	type ApplicationSpec,
	packageApplication,
} from "../src/cd-application.js";
import * as modules from "../src/cd-delivery-module.js";
import { runCdDeploySubcommand } from "../src/cd-deploy.js";
import { type CdRuntime, openCdRuntime } from "../src/cd-runtime.js";
import { campIdOf } from "../src/cd-topology.js";
import type {
	YardDelivery,
	YardObservation,
	YardRelease,
} from "../src/cd-yard-contract.js";
import { yardArtifact } from "../src/cd-yard-release.js";
import { trailLabel } from "../src/cd-yard-trail.js";

const stage = campIdOf("north", "staging");
const live = campIdOf("south", "production");
const bindle = "password-reset";
const tenant = "acme";
const station = "team";
const junctionName = "api-key-rotator";

function image(version: string) {
	return `registry.example.test/shop@sha256:${version.repeat(64)}`;
}

function providers() {
	const build = vi.fn((): never => {
		throw new Error("Package builds are forbidden");
	});
	const observed = new Map<string, YardObservation>();
	const writes: YardRelease[] = [];
	const acknowledge = vi.fn<() => void>();
	function register(
		name: string,
		env: string,
		provider: string,
		resource = name,
	): YardDelivery {
		const productId = `${provider}.container/v1`;
		const configured = registerProviderYard(
			yard(name, {
				provider,
				regions: ["local"],
				camps: [camp(env)],
				bindings: [
					{
						profile: "runtime.container/v1",
						productId,
						properties: { resource },
					},
				],
			}),
			{ providers: () => Layer.empty, mappings: { container: { build } } },
		);
		return {
			yard: configured,
			mode: "prebuilt",
			productId,
			kinds: ["oci"],
			prepare(release) {
				const key = release.app.resource
					? [release.camp, release.app.resource].join(":")
					: release.camp;
				const physicalId = `${name}-${release.app.resource ?? "service"}`;
				return {
					observe: async () => observed.get(key),
					apply: async () => {
						const ref = Buffer.from(release.app.entry).toString();
						writes.push(release);
						observed.set(key, {
							physicalId,
							artifactDigest: ref.slice(ref.indexOf("@") + 1),
							ready: writes.length !== 1,
						});
						acknowledge();
						return physicalId;
					},
				};
			},
		};
	}
	const deliveries = [
		register("north", "staging", "jade"),
		register("south", "production", "oak"),
	];
	const yards = deliveries.map((delivery) => delivery.yard);
	const load = vi
		.spyOn(modules, "defaultModuleImporter")
		.mockImplementation(async () => ({
			station: defineStation(station, { yards, isolation: { tenant } }),
			junctions: [junction(junctionName, { yards })],
			deliveries,
		}));
	onTestFinished(() => {
		load.mockRestore();
	});
	const reroute = () => {
		const changed = [
			deliveries[0],
			register("south", "production", "oak", "substituted"),
		].filter((d) => d !== undefined);
		const yards = changed.map((d) => d.yard);
		load.mockResolvedValueOnce({
			station: defineStation(station, { yards, isolation: { tenant } }),
			junctions: [junction(junctionName, { yards })],
			deliveries: changed,
		});
	};
	return { observed, writes, build, yards, acknowledge, reroute };
}

async function record({ host, cd, ctx }: CdRuntime, version: string) {
	const entry = "image.ref";
	await writeFile(join(host.cwd, entry), image(version));
	const manifest = await packageApplication(
		{
			schemaVersion: "hobo.application/v1",
			kind: "oci",
			bindle,
			entry,
			version,
			platform: "linux",
			arch: "x64",
			files: [entry],
		},
		join(host.cwd, "shop.json"),
		cd,
		ctx,
	);
	await rm(join(host.cwd, entry));
	const result = await cd.ingest.manifest({ manifest }, ctx);
	if (!result.ok) throw new Error(JSON.stringify(result.reasons));
	return result.value;
}

async function promote(
	{ host, cd, ctx }: CdRuntime,
	alias: string,
	target: CampId,
	source?: CampId,
) {
	const result = await runCdDeploySubcommand(host, ["promote", alias], {
		camp: target,
		format: "json",
		...(source && { "source-camp": source }),
	});
	expect(result.ok, JSON.stringify(result)).toBe(true);
	await cd.promotions.tick(ctx);
	await cd.rollouts.tick(ctx);
}

it("promotes retained OCI Freight between registered Yards, rechecks the provider after restart and rolls back without rebuilding", async () => {
	const home = await mkdtemp(join(tmpdir(), "cd-yard-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const { observed, writes, build, yards, acknowledge, reroute } = providers();
	const file = join(home, "destinations.json");
	let now = Date.UTC(2026, 10, 12);
	const open = async () => {
		const opened = await openCdRuntime({
			env: {
				HOBO_TENANT: tenant,
				HOBO_STATION: station,
				HOBO_CD_APPLICATION_TARGETS: file,
			},
			home,
			cwd: home,
			topologyFiles: ["station.ts"],
			simulate: false,
			now: () => now,
		});
		if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
		return opened.value;
	};
	let runtime = await open();
	try {
		const one = await record(runtime, "1");
		const two = await record(runtime, "2");
		const allowed = [one.freightId, two.freightId];
		const authorize = (
			route: string,
			productId = "oak.container/v1",
			yard = "south",
		) =>
			writeFile(
				file,
				JSON.stringify([
					{
						tenant,
						bindle,
						camp: stage,
						allowed,
						delivery: {
							type: "yard",
							station,
							junction: junctionName,
							yard: "north",
						},
					},
					{
						tenant,
						bindle,
						camp: live,
						allowed,
						delivery: {
							type: "yard",
							station,
							junction: route,
							yard,
							productId,
						},
					},
				]),
				{ mode: 0o600 },
			);
		let conductor = runtime.conductor([stage, live]);
		const restart = async () => {
			await runtime.close();
			runtime = await open();
			conductor = runtime.conductor([stage, live]);
		};
		const reconcile = async (
			target: CampId,
			status = ReconcileStatus.CONVERGED,
		) => {
			const report = await conductor.reconcileOnce(target, runtime.ctx);
			expect(
				ReconcileStatus[report.status],
				JSON.stringify(report.reasons),
			).toBe(ReconcileStatus[status]);
			if (report.status === ReconcileStatus.CONVERGED) {
				expect(report.resources).toMatchObject([
					{ physicalId: observed.get(target)?.physicalId, healthy: true },
				]);
			}
		};
		const qualify = async (target: CampId) => {
			await reconcile(target);
			await runtime.cd.inventory.tick(runtime.ctx);
			await runtime.cd.rollouts.tick(runtime.ctx);
			now += CD_DEFAULTS.verificationWindowMs;
			await runtime.cd.verification.tick(runtime.ctx);
			await runtime.cd.rollouts.tick(runtime.ctx);
			await runtime.cd.promotions.tick(runtime.ctx);
			const [promotion] = await runtime.cd.promotions.list({ campId: target });
			expect(promotion?.state, JSON.stringify(promotion?.reasons)).toBe(
				PromotionState.PROMOTED,
			);
		};
		await authorize(junctionName);
		await promote(runtime, one.alias, stage);
		await reconcile(stage, ReconcileStatus.CONVERGING);
		const pendingStage = observed.get(stage);
		if (!pendingStage) throw new Error("Missing first submission");
		observed.set(stage, { ...pendingStage, ready: true });
		await restart();
		await qualify(stage);
		const stageLogs = await runCdDeploySubcommand(runtime.host, ["logs"], {
			camp: stage,
			format: "json",
		});
		expect(stageLogs).toMatchObject({
			data: {
				trails: [
					{ events: [{ type: "trail.Planned" }, { type: "trail.Validated" }] },
				],
			},
		});
		await promote(runtime, one.alias, live, stage);
		const sourceSet = await runtime.cd.desired.current(stage);
		const targetSet = await runtime.cd.desired.current(live);
		expect(targetSet?.planHash).not.toBe(sourceSet?.planHash);
		if (!targetSet) throw new Error("Unresolved target");
		expect(
			(await runtime.cd.desired.resolved(targetSet)).plan.resources,
		).toMatchObject([
			{
				provider: "oak",
				productId: "oak.container/v1",
				realizationParameters: {
					yardBinding: {
						binding: "runtime.container/v1|oak.container/v1|",
						yard: "south",
					},
					yardSource: {
						setId: sourceSet?.setId,
						provider: "jade",
						service: bindle,
						junction: junctionName,
					},
				},
			},
		]);
		reroute();
		await restart();
		await reconcile(live, ReconcileStatus.BLOCKED);
		expect(await runtime.host.readYardTrail?.(targetSet)).toEqual([]);
		await restart();
		await authorize(junctionName, "jade.container/v1", "north");
		await reconcile(live, ReconcileStatus.BLOCKED);
		expect(writes).toHaveLength(1);
		expect(await runtime.host.readYardTrail?.(targetSet)).toEqual([]);
		await authorize("another-junction");
		await reconcile(live, ReconcileStatus.BLOCKED);
		await authorize(junctionName, "jade.container/v1");
		await reconcile(live, ReconcileStatus.BLOCKED);
		await authorize(junctionName);
		observed.set(live, {
			physicalId: "foreign",
			artifactDigest: `sha256:${"3".repeat(64)}`,
			ready: true,
		});
		await reconcile(live, ReconcileStatus.BLOCKED);
		observed.delete(live);
		expect(writes).toHaveLength(1);
		await qualify(live);
		expect(writes).toHaveLength(2);
		expect(writes[0]?.yard).toBe(yards[0]);
		expect(writes[1]?.yard).toBe(yards[1]);
		for (const release of writes) {
			expect(release).toMatchObject({
				tenant,
				station,
				junction: junctionName,
				freight: one.freightId,
				image: image("1"),
				artifactDigest: `sha256:${"1".repeat(64)}`,
			});
		}
		await restart();
		const deployed = observed.get(live);
		if (!deployed) throw new Error("Missing Yard observation");
		observed.set(live, { ...deployed, physicalId: "unrelated" });
		await reconcile(live, ReconcileStatus.BLOCKED);
		observed.set(live, { ...deployed, ready: false });
		await reconcile(live, ReconcileStatus.CONVERGING);
		observed.set(live, deployed);
		await reconcile(live);
		expect(writes).toHaveLength(2);
		await promote(runtime, two.alias, live);
		acknowledge.mockImplementationOnce(() => {
			throw new Error("Lost provider acknowledgement");
		});
		await reconcile(live, ReconcileStatus.BLOCKED);
		expect(writes).toHaveLength(3);
		await restart();
		const pending = observed.get(live);
		if (!pending) throw new Error("Missing provider update");
		observed.delete(live);
		await reconcile(live, ReconcileStatus.BLOCKED);
		expect(writes).toHaveLength(3);
		observed.set(live, pending);
		await qualify(live);
		const result = await runCdDeploySubcommand(runtime.host, ["rollback"], {
			camp: live,
			reason: "restore prior image",
			format: "json",
		});
		expect(result.ok, JSON.stringify(result)).toBe(true);
		await reconcile(live);
		expect(
			writes.map(({ camp, freight, image }) => [camp, freight, image]),
		).toEqual([
			[stage, one.freightId, image("1")],
			[live, one.freightId, image("1")],
			[live, two.freightId, image("2")],
			[live, one.freightId, image("1")],
		]);
		await restart();
		await reconcile(live);
		const logs = await runCdDeploySubcommand(runtime.host, ["logs"], {
			camp: live,
			format: "json",
		});
		const service = sha256Digest(Buffer.from(bindle));
		const route = sha256Digest(Buffer.from(junctionName));
		const validated = {
			type: "trail.Validated",
			data: { physicalIdHash: expect.stringMatching(/^sha256:/) },
		};
		expect(logs).toMatchObject({
			ok: true,
			data: {
				trails: [
					{
						events: [
							{
								type: "trail.Planned",
								data: {
									origin: "ROLLBACK",
									from: { freight: two.freightId, camp: live },
									to: { freight: one.freightId, camp: live },
								},
							},
							validated,
						],
					},
					{
						events: [
							{
								type: "trail.Planned",
								data: {
									from: { freight: one.freightId },
									to: { freight: two.freightId },
								},
							},
							validated,
						],
					},
					{
						setId: targetSet.setId,
						events: [
							{
								type: "trail.Planned",
								data: {
									gateDecisionId: trailLabel(targetSet.gateDecisionId),
									from: {
										yard: "north",
										service,
										junction: route,
										setId: sourceSet?.setId,
										productId: "jade.container/v1",
									},
									to: {
										yard: "south",
										station,
										service,
										junction: route,
										productId: "oak.container/v1",
									},
									trail: {
										schemaVersion: "hobo.trail-definition/v1",
										contentHash: expect.stringMatching(/^sha256:/),
									},
								},
							},
							validated,
						],
					},
				],
			},
		});
		expect(writes).toHaveLength(4);
		const pipelineFile = join(home, "pipeline.json");
		const strategy = "ROLLOUT_STRATEGY_ALL_AT_ONCE";
		const verification = {
			windowMs: String(CD_DEFAULTS.verificationWindowMs),
			suites: [{ suite: "hobo:observed-revision" }],
			requiredObservations: 3,
			failOnNoData: true,
		};
		await writeFile(
			pipelineFile,
			JSON.stringify({
				schemaVersion: "hobo.cd.pipeline/v1",
				name: "shipping",
				bindle,
				nodes: [
					{
						strategy,
						verification,
						name: "first",
						campIds: [stage],
						fromSources: ["origin:manifest"],
					},
					{
						strategy,
						verification,
						name: "second",
						campIds: [live],
						fromNodes: ["first"],
						autoPromotion: "AUTO_PROMOTION_NEWEST",
					},
				],
			}),
		);
		const applied = await runCdDeploySubcommand(
			runtime.host,
			["pipeline", "apply"],
			{ file: pipelineFile, format: "json" },
		);
		expect(applied.ok, JSON.stringify(applied)).toBe(true);
		const initial = await runCdDeploySubcommand(
			runtime.host,
			["promote", two.alias],
			{ camp: stage, format: "json", pipeline: "shipping", node: "first" },
		);
		expect(initial.ok, JSON.stringify(initial)).toBe(true);
		await runtime.cd.promotions.tick(runtime.ctx);
		await runtime.cd.rollouts.tick(runtime.ctx);
		await qualify(stage);
		await runtime.cd.pipelines.tick(runtime.ctx);
		await runtime.cd.promotions.tick(runtime.ctx);
		const [automatic] = await runtime.cd.promotions.list({ campId: live });
		expect(automatic).toMatchObject({
			sourceCampId: stage,
			freightId: two.freightId,
			pipeline: "shipping",
			node: "second",
		});
		const request = (key: string, alias: string, source?: CampId) =>
			runCdDeploySubcommand(runtime.host, ["promote", alias], {
				camp: live,
				format: "json",
				pipeline: "shipping",
				node: "second",
				"idempotency-key": key,
				...(source && { "source-camp": source }),
			});
		const graph = await runtime.cd.pipelines.get("shipping");
		if (!graph) throw new Error("Missing shipping pipeline.");
		const placed = vi.spyOn(runtime.cd.fanout, "qualified").mockResolvedValue({
			decision: create(PlacementDecisionRecordSchema, {
				pipeline: graph.name,
				node: "first",
				placement: "nearby",
				groups: [{ campIds: [stage, live] }],
			}),
			qualifiedCampIds: [stage],
		});
		const upstream = vi.spyOn(runtime.cd.pipelines, "get").mockResolvedValue({
			...graph,
			nodes: graph.nodes.map((node) =>
				node.name === "first"
					? { ...node, campIds: [], placement: "nearby" }
					: { ...node, requiredSoakMs: 60_000n },
			),
		});
		expect((await request("soaking", two.alias, stage)).ok).toBe(false);
		now += 60_000;
		expect((await request("unqualified", two.alias, live)).ok).toBe(false);
		const via = await runtime.cd.pipelines.available({
			pipeline: graph.name,
			node: "second",
		});
		const admitted = vi
			.spyOn(runtime.cd.pipelines, "available")
			.mockResolvedValue(via);
		const missing = vi
			.spyOn(runtime.cd.freight, "qualifications")
			.mockResolvedValue([]);
		expect((await request("missing-proof", two.alias, stage)).ok).toBe(false);
		missing.mockRestore();
		admitted.mockRestore();
		const selected = await request("placed", two.alias, stage);
		expect(selected).toMatchObject({
			ok: true,
			data: { promotion: { sourceCampId: stage } },
		});
		expect(placed).toHaveBeenCalledWith({
			pipeline: graph.name,
			node: "first",
		});
		upstream.mockRestore();
		placed.mockRestore();
		const approved = vi
			.spyOn(runtime.cd.freight, "approvals")
			.mockResolvedValue([
				create(FreightApprovedRecordSchema, {
					freightId: one.freightId,
					campId: live,
					approvedAt: new Date(now).toISOString(),
					expiresAt: new Date(now + 60_000).toISOString(),
				}),
			]);
		const hotfix = await request("hotfix", one.alias);
		expect(hotfix.ok).toBe(true);
		expect(hotfix).not.toHaveProperty("data.promotion.sourceCampId");
		approved.mockRestore();
		const origins = await runtime.cd.pipelines.apply(
			{
				...graph,
				nodes: graph.nodes.map((node) => ({
					...node,
					fromSources: ["origin:manifest"],
				})),
			},
			runtime.ctx,
		);
		expect(origins.ok).toBe(true);
		const direct = await request("origin", one.alias);
		expect(direct.ok).toBe(true);
		expect(direct).not.toHaveProperty("data.promotion.sourceCampId");
		const inferred = await request("retry", two.alias);
		expect(inferred.ok, JSON.stringify(inferred)).toBe(true);
		await restart();
		const withdrawn = vi
			.spyOn(runtime.cd.pipelines, "available")
			.mockResolvedValue([]);
		expect(await request("retry", two.alias)).toMatchObject({
			ok: true,
			data: { promotion: { sourceCampId: stage } },
		});
		expect((await request("retry", two.alias, live)).ok).toBe(false);
		expect(withdrawn).not.toHaveBeenCalled();
		withdrawn.mockRestore();
		expect(build).not.toHaveBeenCalled();
	} finally {
		await runtime.close();
	}
});

it("requires a digest-only OCI reference and binds every byte in a multi-file application", () => {
	const member = (value: string) => {
		const entry = Buffer.from(value);
		return {
			spec: {
				schemaVersion: "hobo.application/v1",
				bindle,
				version: "1",
				kind: "oci",
				platform: "linux",
				arch: "x64",
				entry: "image.ref",
				files: ["image.ref"],
			} satisfies ApplicationSpec,
			entry,
			files: new Map([["image.ref", entry]]),
		};
	};
	const pinned = image("a");
	expect(yardArtifact(member(`${pinned}\n`))).toEqual({
		image: pinned,
		artifactDigest: `sha256:${"a".repeat(64)}`,
	});
	for (const invalid of [
		"repo:latest",
		pinned.replace("shop@", "shop:latest@"),
		`https://${pinned}`,
		`user@${pinned}`,
		pinned.replace("/shop@", "/../shop@"),
		`${pinned}\nsecond`,
		pinned.slice(0, -1),
	]) {
		expect(() => yardArtifact(member(invalid))).toThrow();
	}
	const service = member("binary");
	const bundle = {
		...service,
		spec: {
			...service.spec,
			kind: "service" as const,
			files: ["image.ref", "settings"],
		},
	};
	bundle.files.set("settings", Buffer.from("one"));
	const first = yardArtifact(bundle);
	bundle.files.set("settings", Buffer.from("two"));
	expect(yardArtifact(bundle)).not.toEqual(first);
});

it("pins each retained service before writing, resumes in dependency order and records a distinct Trail per route", async () => {
	const home = await mkdtemp(join(tmpdir(), "yard-graph-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const { observed, writes, build } = providers();
	const file = join(home, "grants.json");
	let now = Date.UTC(2026, 10, 12);
	const open = async () => {
		const opened = await openCdRuntime({
			env: {
				HOBO_TENANT: tenant,
				HOBO_STATION: station,
				HOBO_CD_APPLICATION_TARGETS: file,
			},
			home,
			cwd: home,
			topologyFiles: ["station.ts"],
			simulate: false,
			now: () => now,
		});
		if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
		return opened.value;
	};
	let runtime = await open();
	try {
		const entry = "image.ref";
		const member = {
			kind: "oci",
			entry,
			platform: "linux",
			arch: "x64",
			files: [entry],
		};
		const api = { ...member, name: "api", directory: "api" };
		const spec = {
			schemaVersion: "hobo.application/v1",
			...member,
			bindle,
			version: "1",
			dependsOn: ["api"],
			services: [api],
		};
		const capture = (value: Parameters<typeof packageApplication>[0]) =>
			packageApplication(
				value,
				join(home, "shop.json"),
				runtime.cd,
				runtime.ctx,
			);
		await mkdir(join(home, "api"));
		await writeFile(join(home, entry), image("1"));
		await writeFile(join(home, "api", entry), image("2"));
		await expect(
			capture({ ...spec, services: [{ ...api, dependsOn: ["application"] }] }),
		).rejects.toThrow(/yclic/);
		await expect(capture({ ...spec, dependsOn: ["absent"] })).rejects.toThrow();
		await expect(capture({ ...spec, services: [api, api] })).rejects.toThrow();
		const manifest = await capture(spec);
		await writeFile(join(home, entry), image("3"));
		await writeFile(join(home, "api", entry), image("4"));
		const second = await capture({ ...spec, version: "2" });
		await rm(join(home, "api"), { recursive: true });
		await rm(join(home, entry));
		const result = await runtime.cd.ingest.manifest({ manifest }, runtime.ctx);
		if (!result.ok) throw new Error(JSON.stringify(result.reasons));
		const { alias, freightId } = result.value;
		const next = await runtime.cd.ingest.manifest(
			{ manifest: second },
			runtime.ctx,
		);
		if (!next.ok) throw new Error(JSON.stringify(next.reasons));
		const grant = async (productId: string) =>
			writeFile(
				file,
				JSON.stringify([
					{
						tenant,
						bindle,
						camp: stage,
						allowed: [freightId, next.value.freightId],
						delivery: {
							type: "yard",
							station,
							junction: junctionName,
							yard: "north",
							products: [
								{ resource: "api", productId: "jade.container/v1" },
								{ resource: "application", productId },
							],
						},
					},
				]),
				{ mode: 0o600 },
			);
		await grant("jade.container/v1");
		await promote(runtime, alias, stage);
		const current = await runtime.cd.desired.current(stage);
		if (!current) throw new Error("Missing multi-service plan");
		const { plan } = await runtime.cd.desired.resolved(current);
		expect(plan.dependencyOrder).toEqual(["api", "application"]);
		expect(plan.resources).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: "api", deps: [] }),
				expect.objectContaining({ name: "application", deps: ["api"] }),
			]),
		);
		const reconcile = async (status: ReconcileStatus) => {
			const report = await runtime
				.conductor([stage])
				.reconcileOnce(stage, runtime.ctx);
			expect(
				ReconcileStatus[report.status],
				JSON.stringify(report.reasons),
			).toBe(ReconcileStatus[status]);
			return report.resources;
		};
		await grant("other.container/v1");
		await reconcile(ReconcileStatus.BLOCKED);
		expect(writes).toHaveLength(0);
		await grant("jade.container/v1");
		await reconcile(ReconcileStatus.CONVERGING);
		expect(writes.map((w) => w.app.resource)).toEqual(["api"]);
		const key = `${stage}:api`;
		const pending = observed.get(key);
		if (!pending) throw new Error("Missing pending API");
		observed.set(key, { ...pending, ready: true });
		await runtime.close();
		runtime = await open();
		expect(await reconcile(ReconcileStatus.CONVERGED)).toMatchObject([
			{ physicalId: "north-api", healthy: true },
			{ physicalId: "north-application", healthy: true },
		]);
		await reconcile(ReconcileStatus.CONVERGED);
		expect(
			writes.map((w) => [
				w.freight,
				w.app.resource,
				Buffer.from(w.app.entry).toString(),
				[...w.app.files.keys()],
			]),
		).toEqual([
			[freightId, "api", image("2"), [entry]],
			[freightId, "application", image("1"), [entry]],
		]);
		expect(writes[0]?.owner).not.toBe(writes[1]?.owner);
		const logs = await runCdDeploySubcommand(runtime.host, ["logs"], {
			camp: stage,
			format: "json",
		});
		expect(logs).toMatchObject({
			data: {
				trails: expect.arrayContaining(
					["api", "application"].map((resource) =>
						expect.objectContaining({
							resource,
							events: [
								expect.objectContaining({ type: "trail.Planned" }),
								expect.objectContaining({ type: "trail.Validated" }),
							],
						}),
					),
				),
			},
		});
		const finish = async () => {
			await runtime.cd.inventory.tick(runtime.ctx);
			await runtime.cd.rollouts.tick(runtime.ctx);
			now += CD_DEFAULTS.verificationWindowMs;
			await runtime.cd.verification.tick(runtime.ctx);
			await runtime.cd.rollouts.tick(runtime.ctx);
			await runtime.cd.promotions.tick(runtime.ctx);
			const [promotion] = await runtime.cd.promotions.list({ campId: stage });
			expect(promotion?.state, JSON.stringify(promotion?.reasons)).toBe(
				PromotionState.PROMOTED,
			);
		};
		await finish();
		await promote(runtime, next.value.alias, stage);
		await reconcile(ReconcileStatus.CONVERGED);
		await finish();
		const restored = await runCdDeploySubcommand(runtime.host, ["rollback"], {
			camp: stage,
			reason: "restore both services",
			format: "json",
		});
		expect(restored.ok, JSON.stringify(restored)).toBe(true);
		await runtime.close();
		runtime = await open();
		await reconcile(ReconcileStatus.CONVERGED);
		expect(
			writes.slice(2).map((w) => [w.freight, w.app.resource, w.image]),
		).toEqual([
			[next.value.freightId, "api", image("4")],
			[next.value.freightId, "application", image("3")],
			[freightId, "api", image("2")],
			[freightId, "application", image("1")],
		]);
		expect(build).not.toHaveBeenCalled();
	} finally {
		await runtime.close();
	}
});
