import { create } from "@bufbuild/protobuf";
import type { JsonObject } from "@hobo/core";
import { describe, expect, it } from "vitest";
import {
	ArtifactKind,
	SelectionStrategy,
	SubscriptionKind,
	SubscriptionRecordSchema,
} from "../../src/_generated/cd_pb.js";
import { createArtifactStore } from "../../src/artifacts/index.js";
import {
	createJournalCiEventReader,
	hoboCiSource,
} from "../../src/compose/ci-bridge.js";
import type { CiEventReader } from "../../src/ports.js";
import { assemble } from "../../src/sources/assembly.js";
import { createCiDriver } from "../../src/sources/drivers/hobo-ci.js";
import { createRailDriver } from "../../src/sources/drivers/hobo-rail.js";
import { encode } from "../../src/sources/json.js";
import {
	clock,
	context,
	digestOf,
	MemoryEventStore,
	OPERATOR,
	type RailEvent,
	railReader,
	signal,
	TENANT,
} from "./support.js";

const railSub = create(SubscriptionRecordSchema, {
	name: "rail",
	kind: SubscriptionKind.HOBO_RAIL,
	locator: "rail-prod",
});
const D1 = digestOf("rail-v1");
const D2 = digestOf("rail-v2");
const D3 = digestOf("rail-v3");

describe("HOBO_RAIL driver", () => {
	it("discovers one artifact per approved Rail digest; a digest approved twice is discovered once", async () => {
		const reader = railReader([
			{
				cursor: "1",
				railId: "rail-prod",
				railDigest: D1,
				status: "approved",
				stationId: "st",
			},
			{
				cursor: "2",
				railId: "rail-prod",
				railDigest: D1,
				status: "active",
				stationId: "st",
			},
			{
				cursor: "3",
				railId: "rail-prod",
				railDigest: D1,
				status: "approved",
				stationId: "st",
			},
			{
				cursor: "4",
				railId: "rail-other",
				railDigest: D2,
				status: "approved",
				stationId: "st",
			},
		]);
		const outcome = await createRailDriver({ readRailEvents: reader }).discover(
			{ source: "rails", subscription: railSub, signal },
			context(clock().now),
		);
		if (!outcome.ok) throw new Error("rail");
		expect(outcome.value.artifacts.map((item) => item.version)).toEqual([D1]);
		expect(outcome.value.artifacts[0]?.artifact?.coordinate).toBe(
			`rail:rail-prod@${D1}`,
		);
	});

	it("never discovers a retired Rail and resumes after its cursor", async () => {
		const events: RailEvent[] = [
			{
				cursor: "1",
				railId: "rail-prod",
				railDigest: D1,
				status: "approved",
				stationId: "st",
			},
			{
				cursor: "2",
				railId: "rail-prod",
				railDigest: D1,
				status: "retired",
				stationId: "st",
			},
			{
				cursor: "3",
				railId: "rail-prod",
				railDigest: D2,
				status: "approved",
				stationId: "st",
			},
		];
		const driver = createRailDriver({ readRailEvents: railReader(events) });
		const ctx = context(clock().now);
		const first = await driver.discover(
			{ source: "rails", subscription: railSub, signal },
			ctx,
		);
		if (!first.ok) throw new Error("rail");
		expect(first.value.artifacts.map((item) => item.version)).toEqual([D2]);
		events.push({
			cursor: "4",
			railId: "rail-prod",
			railDigest: D3,
			status: "approved",
			stationId: "st",
		});
		const second = await driver.discover(
			{
				source: "rails",
				subscription: railSub,
				cursor: first.value.cursor,
				signal,
			},
			ctx,
		);
		expect(
			second.ok && second.value.artifacts.map((item) => item.version),
		).toEqual([D3]);
	});

	it("refuses without a RailEventReader", async () => {
		const outcome = await createRailDriver({}).discover(
			{ source: "rails", subscription: railSub, signal },
			context(clock().now),
		);
		expect(!outcome.ok && outcome.reasons[0]?.code).toBe(
			"source-driver-unavailable",
		);
	});
});

const bundle = encode("wasm-bytes");

type CiEvent = Readonly<{ cursor: string; type: string; data: JsonObject }>;

function ciEvent(
	cursor: string,
	runId: string,
	status: string,
	sha: string,
	pipelineId = "web-build",
): CiEvent {
	const lease = {
		id: `lease-${runId}`,
		pipelineId,
		repository: "acme/web",
		headSha: "c".repeat(40),
		result: {
			id: runId,
			backend: "dagger",
			status,
			artifacts: [{ path: "dist/web.wasm", sha256: sha }],
		},
	};
	return {
		cursor,
		type: "ci.PipelineResultObserved",
		data: { type: "ci.PipelineResultObserved", detail: JSON.stringify(lease) },
	};
}

function ciReader(
	events: ReadonlyArray<
		Readonly<{ cursor: string; type: string; data: JsonObject }>
	>,
): CiEventReader {
	return async function* (after) {
		const start =
			after === undefined
				? 0
				: events.findIndex((event) => event.cursor === after) + 1;
		for (const event of events.slice(start)) yield event;
	};
}

const ciSub = create(SubscriptionRecordSchema, {
	name: "wasm",
	kind: SubscriptionKind.HOBO_CI,
	locator: "web-build",
	selection: SelectionStrategy.NEWEST_BUILD,
	artifactName: "dist/web.wasm",
	artifactKind: ArtifactKind.WASM_COMPONENT,
});

describe("HOBO_CI driver", () => {
	it("delivers only the active tenant's verified journal outputs into the content store and resumes at the cursor", async () => {
		const store = new MemoryEventStore();
		const now = clock().now;
		const base = { store, tenant: TENANT, now };
		const artifacts = createArtifactStore({ backend: "memory" }, base);
		const source = hoboCiSource({
			name: "web",
			bindle: "web",
			pipeline: "web-build",
			outputs: [
				{ path: "dist/web.wasm", kind: ArtifactKind.WASM_COMPONENT },
				{ path: "bindle.json", kind: ArtifactKind.SOURCE_TREE },
			],
		});
		const declaration = encode(JSON.stringify({ name: "web" }));
		const [app, manifest] = source.subscriptions;
		if (!app || !manifest) throw new Error("missing CI outputs");
		const append = async (
			tenant: string,
			run: string,
			bytes: Uint8Array,
			digest = digestOf(bytes),
		) => {
			const data = {
				pipelineId: "web-build",
				id: run,
				result: {
					id: "web-build",
					status: "succeeded",
					artifacts: [
						{
							path: "bindle.json",
							sha256: digestOf(declaration),
							data: Buffer.from(declaration).toString("base64"),
						},
						{
							path: "dist/web.wasm",
							sha256: digest,
							data: Buffer.from(bytes).toString("base64"),
						},
					],
				},
			};
			await store.append(
				run,
				[
					{
						type: "ci.PipelineResultObserved",
						data: { detail: JSON.stringify(data) },
					},
				],
				{ actor: OPERATOR, tenant, expectedSeq: 0 },
			);
		};
		await append("another", "private", encode("private"));
		await append(TENANT, "current", bundle);
		const discover = async (cursor?: string, subscription = app) =>
			createCiDriver({
				readCiEvents: createJournalCiEventReader(base),
				artifacts,
			}).discover(
				{
					source: "web",
					subscription,
					signal,
					...(cursor && { cursor }),
				},
				context(now),
			);
		const first = await discover();
		if (!first.ok) throw new Error(JSON.stringify(first.reasons));
		expect(first.value.artifacts.map((a) => a.version)).toEqual(["current"]);
		expect(await artifacts.get(digestOf(bundle))).toEqual(bundle);
		const declared = await discover(undefined, manifest);
		if (!declared.ok) throw new Error(JSON.stringify(declared.reasons));
		const fresh = [...first.value.artifacts, ...declared.value.artifacts];
		const release = assemble({ source, history: [], fresh });
		expect(release.freight).toHaveLength(1);
		expect(release.freight[0]?.manifest.declarationHash).toBe(
			digestOf(declaration),
		);
		expect(await artifacts.get(digestOf(declaration))).toEqual(declaration);
		expect(
			assemble({
				source,
				history: [],
				fresh: [
					...first.value.artifacts,
					...declared.value.artifacts.map((a) => ({
						...a,
						version: "previous",
					})),
				],
			}).freight,
		).toHaveLength(0);
		expect(await artifacts.has(digestOf("private"))).toBe(false);
		const resumed = await discover(first.value.cursor);
		expect(resumed.ok && resumed.value.artifacts).toEqual([]);
		await append(TENANT, "broken", encode("altered"), digestOf(bundle));
		const broken = await discover(first.value.cursor);
		expect(!broken.ok && broken.reasons[0]?.code).toBe(
			"source-upstream-invalid",
		);
		expect(await artifacts.has(digestOf("altered"))).toBe(false);
	});

	it("discovers outputs of passing runs, verified by reading the bytes back", async () => {
		const sha = digestOf(bundle).slice(7);
		const driver = createCiDriver({
			readCiEvents: ciReader([
				ciEvent("1", "run-1", "failed", sha),
				ciEvent("2", "run-2", "passed", sha),
				{ cursor: "3", type: "ci.JobQueued", data: {} },
				ciEvent("4", "run-3", "passed", sha, "other-pipeline"),
			]),
			readCiArtifact: async (runId, path) =>
				runId === "run-2" && path === "dist/web.wasm" ? bundle : undefined,
		});
		const outcome = await driver.discover(
			{ source: "web", subscription: ciSub, signal },
			context(clock().now),
		);
		if (!outcome.ok) throw new Error(JSON.stringify(outcome.reasons));
		expect(
			outcome.value.artifacts.map((item) => [
				item.version,
				item.artifact?.digest,
				item.commit,
			]),
		).toEqual([["run-2", digestOf(bundle), "c".repeat(40)]]);
		expect(JSON.parse(outcome.value.cursor)).toEqual({ at: "4" });
	});

	it("matches a repository locator only by repository and a pipeline locator only by pipeline id", async () => {
		const sha = digestOf(bundle).slice(7);
		const impostor = (cursor: string, run: string, lease: JsonObject) => ({
			cursor,
			type: "ci.PipelineResultObserved",
			data: {
				detail: JSON.stringify({
					...lease,
					result: {
						id: run,
						status: "passed",
						artifacts: [{ path: "dist/web.wasm", sha256: sha }],
					},
				}),
			},
		});
		const driver = createCiDriver({
			readCiEvents: ciReader([
				impostor("1", "run-1", {
					pipelineId: "acme/web",
					repository: "evil/repo",
				}),
				impostor("2", "run-2", { repository: "web-build" }),
			]),
			readCiArtifact: async () => bundle,
		});
		for (const locator of ["acme/web", "web-build"]) {
			const outcome = await driver.discover(
				{
					source: "web",
					subscription: create(SubscriptionRecordSchema, { ...ciSub, locator }),
					signal,
				},
				context(clock().now),
			);
			expect(outcome.ok && outcome.value.artifacts, locator).toEqual([]);
		}
	});

	it("refuses when the read-back bytes differ from the recorded sha256", async () => {
		const driver = createCiDriver({
			readCiEvents: ciReader([
				ciEvent("1", "run-1", "passed", digestOf(bundle).slice(7)),
			]),
			readCiArtifact: async () => encode("tampered"),
		});
		const outcome = await driver.discover(
			{ source: "web", subscription: ciSub, signal },
			context(clock().now),
		);
		expect(!outcome.ok && outcome.reasons[0]?.code).toBe(
			"source-upstream-invalid",
		);
	});
});
