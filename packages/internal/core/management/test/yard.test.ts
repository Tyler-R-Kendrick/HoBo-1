import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { expect, it } from "vitest";
import {
	IncidentStream,
	projectOperations,
	readYardProject,
	type YardProject,
} from "../src/operations.js";

const scope = { tenant: "books", project: "gallery", environment: "prod" };
const deploymentId = "site";
const bindleHash = "sha256:abc";
const actor = { kind: "user", id: "user:operator" } as const;
const stream = new IncidentStream(scope, {
	async send() {
		return { status: "rejected", code: "capacity" };
	},
});
const release = {
	...scope,
	seq: 1,
	at: 1,
	kind: "release" as const,
	release: {
		deploymentId,
		bindleHash,
		version: 1,
		revision: "rev-1",
		services: [
			{ node: "resource:web", owner: "team", routes: ["gallery"], storage: [] },
		],
	},
};
const probe = {
	...scope,
	seq: 2,
	at: 2,
	kind: "probe" as const,
	probe: {
		node: "resource:web",
		revision: "rev-1",
		healthy: true,
		verified: true,
	},
};
async function observe(source: YardProject) {
	const result = await readYardProject(source);
	return (
		result &&
		projectOperations(result.scope, result.allowed, result.facts, result.now)
	);
}
it("reads a durable Yard after restart, checks inventory, and degrades when the deployment advances", async () => {
	const dataDir = mkdtempSync(join(tmpdir(), "hobo-ops-"));
	try {
		const writer = createRuntimeLocalEventStore({ dataDir });
		try {
			await writer.append(
				"deployment:site",
				[
					{
						type: "deployment.Imported",
						data: { deploymentId, bindleHash, resources: ["web"] },
					},
				],
				{ expectedSeq: 0, actor, tenant: scope.tenant },
			);
		} finally {
			writer.close();
		}
		const store = createRuntimeLocalEventStore({ dataDir });
		try {
			const source = {
				scope,
				store,
				allowed: () => true,
				history: [probe, release],
				now: 3,
				stream,
			};
			expect(await observe(source)).toMatchObject({
				partial: false,
				revision: "rev-1",
				releaseState: "deployed",
				services: [{ health: "healthy", id: "resource:web" }],
			});
			for (const patch of [
				{ version: 2 },
				{ services: [] },
				{ bindleHash: "foreign" },
				{ deploymentId: "gone" },
			]) {
				expect(
					await observe({
						...source,
						history: [
							{ ...release, release: { ...release.release, ...patch } },
						],
					}),
				).toMatchObject({ partial: true, revision: null, services: [] });
			}
			expect(
				await observe({
					...source,
					history: [{ ...release, tenant: "outside" }],
				}),
			).toBeUndefined();
			expect(
				await observe({
					...source,
					history: [{ ...release, environment: "other" }],
				}),
			).toBeUndefined();
			expect(
				await observe({
					...source,
					history: [{ ...release, project: "other" }],
				}),
			).toBeUndefined();
			await store.append(
				"deployment:site",
				[
					{
						type: "resource.Destroyed",
						data: { deploymentId, resourceId: "web" },
					},
				],
				{ expectedSeq: 1, actor, tenant: scope.tenant },
			);
			expect(await observe(source)).toMatchObject({
				partial: true,
				services: [{ health: "unknown" }],
			});
			expect(
				await observe({
					...source,
					history: [
						{ ...release, release: { ...release.release, version: 2 } },
						probe,
					],
				}),
			).toMatchObject({ partial: false, services: [{ health: "unknown" }] });
		} finally {
			store.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
it("does not read ungranted journals and rechecks grants after I/O", async () => {
	let reads = 0;
	const source: YardProject = {
		scope,
		history: [release],
		now: 3,
		stream,
		allowed: () => false,
		store: {
			async *read() {
				reads++;
				yield* [];
			},
		},
	};
	expect(await readYardProject(source)).toBeUndefined();
	expect(reads).toBe(0);
	expect(
		await readYardProject({ ...source, allowed: () => !reads }),
	).toBeUndefined();
	expect(reads).toBe(1);
});
it("rejects an inconsistent journal instead of trusting an approved label", async () => {
	const row = {
		id: "e",
		type: "deployment.Imported",
		tenant: scope.tenant,
		streamId: "deployment:site",
		actor,
		ts: new Date(1).toISOString(),
		seq: 1,
		v: 1,
		data: { deploymentId, bindleHash, resources: ["web"] },
	};
	for (const patch of [
		{ tenant: "outside" },
		{ project: "other" },
		{ seq: 2 },
		{ streamId: "deployment:other" },
		{ data: { ...row.data, deploymentId: "elsewhere" } },
		{ data: { ...row.data, tenant: "other" } },
	]) {
		const result = await observe({
			scope,
			history: [release, probe],
			stream,
			now: 3,
			allowed: () => true,
			store: {
				async *read() {
					yield { ...row, ...patch };
				},
			},
		});
		expect(result).toMatchObject({
			partial: true,
			revision: null,
			services: [],
		});
	}
});

it("checks the grant, journal and inventory predicates against every combination", async () => {
	const row = {
		id: "e",
		type: "deployment.Imported",
		tenant: scope.tenant,
		streamId: "deployment:site",
		actor,
		ts: new Date(1).toISOString(),
		seq: 1,
		v: 1,
		data: { deploymentId, bindleHash, resources: ["web"] },
	};
	for (let mask = 0; mask < 512; mask++) {
		const bit = (index: number) => (mask & (1 << index)) !== 0;
		let opened = false;
		const source: YardProject = {
			scope,
			now: 3,
			stream,
			allowed: () => (opened ? bit(1) : bit(0)),
			store: {
				async *read() {
					opened = true;
					yield {
						...row,
						tenant: bit(2) ? scope.tenant : "another",
						project: bit(3) ? scope.project : "elsewhere",
						seq: bit(4) ? 1 : 2,
					};
					if (!bit(5)) yield { ...row, id: "next", seq: 2 };
				},
			},
			history: [
				{
					...release,
					release: {
						...release.release,
						bindleHash: bit(6) ? bindleHash : "stale",
						services: bit(7) ? release.release.services : [],
					},
				},
				{ ...probe, probe: { ...probe.probe, verified: bit(8) } },
			],
		};
		const view = await observe(source);
		expect(opened).toBe(bit(0));
		expect(view !== undefined).toBe((mask & 3) === 3);
		expect(view?.revision === "rev-1").toBe((mask & 223) === 223);
		expect(view?.services[0]?.health === "healthy").toBe(mask === 511);
	}
});

it("folds a duplicated checkpoint once and refuses conflicting sequences before opening a store", async () => {
	const checkpoint = {
		...release,
		release: { ...release.release, version: 201 },
	};
	const { release: payload, ...rest } = checkpoint;
	const reordered = { release: payload, ...rest };
	let reads = 0;
	const source: YardProject = {
		scope,
		stream,
		now: 3,
		allowed: () => true,
		history: [
			probe,
			...Array.from({ length: 500 }, (_, index) =>
				index % 2 ? checkpoint : reordered,
			),
		],
		store: {
			async *read(streamId) {
				reads++;
				for (let seq = 1; seq <= 201; seq++)
					yield {
						id: String(seq),
						type: "deployment.Imported",
						tenant: scope.tenant,
						streamId,
						actor,
						ts: new Date(1).toISOString(),
						seq,
						v: 1,
						data: { deploymentId, bindleHash, resources: ["web"] },
					};
			},
		},
	};
	expect(await observe(source)).toMatchObject({
		partial: false,
		seq: 2,
		revision: "rev-1",
		services: [{ health: "healthy" }],
	});
	expect(reads).toBe(1);
	expect(
		await readYardProject({ ...source, history: [checkpoint, release] }),
	).toBeUndefined();
	expect(reads).toBe(1);
});

it("denies a mistakenly asynchronous grant before history reads and after a pending journal lookup", async () => {
	let reads = 0;
	const source: YardProject = {
		scope,
		stream,
		now: 3,
		history: [release],
		allowed: () => true,
		store: {
			async *read() {
				reads++;
				yield* [];
			},
		},
	};
	Object.assign(source, { allowed: async () => false });
	expect(await readYardProject(source)).toBeUndefined();
	expect(reads).toBe(0);
	Object.assign(source, {
		allowed: () => (reads === 0 ? true : Promise.resolve(false)),
	});
	expect(await readYardProject(source)).toBeUndefined();
	expect(reads).toBe(1);
});
