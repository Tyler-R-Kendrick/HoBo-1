import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactKind, type CdContext, type Digest } from "@hobo/cd-core";
import { createArtifactStore, sha256Digest } from "@hobo/cd-core/artifacts";
import {
	createPostgresFleetEventStore,
	type PostgresFleetMember,
} from "@hobo/data-eventstore-postgres";
import {
	canonicalJson,
	type DurableEventStore,
	type EventPosition,
} from "@hobo-labs/core";
import { continuityFleetPlan } from "@hobo-labs/engine/matching/routing";
import pg from "pg";
import { expect, it } from "vitest";
import { z } from "zod";
import {
	backupSqliteJournal,
	captureReleaseSnapshot,
	RELEASE_RECOVERY_STREAM,
	type RestoreBindings,
	type RestoreDestination,
	restoreReleaseJournal,
} from "../src/cd-release-restore.js";
import { openCdStore } from "../src/cd-store.js";
import { createDurableHostingMutationJournal } from "../src/hosting-mutation-journal.js";

const now = Date.UTC(2026, 11, 1);
const ctx: CdContext = {
	tenant: "north",
	principal: { kind: "service", id: "recovery" },
	now: () => now,
};
const append = {
	tenant: ctx.tenant,
	actor: ctx.principal,
	expectedSeq: 0,
	fenceToken: 1n,
};
const digest = (text: string) => sha256Digest(Buffer.from(text));
const object = Buffer.from("checkout 2.3.0");
const content = sha256Digest(object);
const receipt = { mutationId: "provider-version", requestDigest: content };
function journal(store: DurableEventStore) {
	return createDurableHostingMutationJournal({
		store,
		tenantId: ctx.tenant,
		actor: ctx.principal,
		fenceToken: 1n,
		nowMs: ctx.now,
	});
}
const reads = async function* (store: Pick<DurableEventStore, "readAll">) {
	let after: EventPosition | undefined;
	for (;;) {
		let count = 0;
		for await (const row of store.readAll(
			after === undefined ? { limit: 100 } : { limit: 100, after },
		)) {
			after = row.position;
			count++;
			yield row.event;
		}
		if (!count) return;
	}
};

async function seed(store: DurableEventStore) {
	const sent = new Map<string, Digest>();
	await store.append(
		"camp",
		[
			{
				type: "env.Promoted",
				data: { campId: "east/shop", version: "2.3.0", digest: content },
			},
			{
				type: "freight.Approved",
				data: { expiresAt: now + 60000, version: "2.4.0" },
			},
		],
		append,
	);
	const mutations = journal(store);
	await mutations.claim(receipt);
	await mutations.acknowledge(receipt.mutationId, receipt.requestDigest);
	for (let i = 0; i < 1000; i++) {
		const operationId = digest(`operation-${i}`);
		const requestDigest = digest(`release-${i}`);
		const data = { operationId, requestDigest, fence: "1" };
		await store.append(
			`cd-operation-key-${operationId}`,
			[
				{
					type: "release.OperationKeyBound",
					data: { operationId, requestDigest },
				},
			],
			append,
		);
		if (i % 4 === 0) continue;
		await store.append(
			`cd-operation-${operationId}`,
			[{ type: "release.OperationIntent", data }],
			append,
		);
		const evidenceDigest = digest(`receipt-${i}`);
		if (sent.has(operationId)) throw new Error("duplicate dispatch");
		sent.set(operationId, evidenceDigest);
		const accepted = {
			type: "release.OperationAccepted",
			data: { ...data, evidenceDigest },
		};
		await store.append(
			`cd-operation-${operationId}`,
			[i % 4 === 1 ? { type: "release.OperationUncertain", data } : accepted],
			{ ...append, expectedSeq: 1 },
		);
	}
	return sent;
}

function recovery(
	sent: Map<string, Digest>,
	artifacts: RestoreBindings["artifacts"],
): RestoreBindings {
	return {
		artifacts,
		authority: async () => ({
			tenant: ctx.tenant,
			generation: 2n,
			activeWriters: 0,
			expiresAtMs: now + 60000,
		}),
		async project(store) {
			const active: string[] = [];
			for await (const event of store.read("camp")) {
				if (event.type === "freight.Approved") {
					const data = z
						.object({ expiresAt: z.number(), version: z.string() })
						.parse(event.data);
					if (data.expiresAt <= ctx.now()) throw new Error("approval expired");
					active.push(data.version);
				}
				if (event.type === "env.Promoted") {
					const data = z
						.object({ digest: z.literal(content), version: z.string() })
						.parse(event.data);
					active.push(data.version);
				}
			}
			expect(active).toEqual(["2.3.0", "2.4.0"]);
			return { digest: digest(canonicalJson(active)), objects: [content] };
		},
		async reconcile(store) {
			const keys = new Set<string>();
			const accepted = new Set<string>();
			let acknowledged = 0;
			for await (const event of reads(store)) {
				if (!event.type.startsWith("release.Operation")) continue;
				const { operationId, evidenceDigest } = z
					.object({
						operationId: z.string(),
						evidenceDigest: z.string().optional(),
					})
					.parse(event.data);
				if (event.type === "release.OperationKeyBound") keys.add(operationId);
				if (event.type === "release.OperationAccepted") {
					expect(evidenceDigest).toBe(sent.get(operationId));
					acknowledged++;
					accepted.add(operationId);
				}
				if (
					event.type === "release.OperationUncertain" &&
					sent.has(operationId)
				)
					accepted.add(operationId);
			}
			expect(acknowledged).toBe(500);
			expect(keys.size).toBe(1000);
			return { accepted: accepted.size, pending: keys.size - accepted.size };
		},
	};
}
async function verify(
	source: DurableEventStore,
	destination: RestoreDestination,
	artifacts: RestoreBindings["artifacts"],
	sent: Map<string, Digest>,
) {
	const bindings = recovery(sent, artifacts);
	const capture = () =>
		captureReleaseSnapshot(source, 1n, bindings.project, ctx);
	const snapshot = await capture();
	expect(snapshot.count).toBe(2504);
	expect(snapshot).toMatchObject({ operations: 1000, acknowledged: 500 });
	const result = await restoreReleaseJournal(
		snapshot,
		destination,
		bindings,
		ctx,
	);
	expect(result.snapshot).toEqual(snapshot);
	expect(result.receipts).toEqual({ accepted: 750, pending: 250 });
	expect(sent.size).toBe(750);
	expect(await capture()).toEqual(snapshot);
	const selection =
		destination.backend === "sqlite"
			? ({ backend: "sqlite", path: destination.path } as const)
			: ({
					backend: "postgres",
					url: destination.member.connectionString,
					poolSize: 2,
					statementTimeoutMs: 30000,
					minMajorVersion: 16,
				} as const);
	const reopened = await openCdStore(selection, ctx);
	try {
		expect(await journal(reopened.store).inspect?.(receipt)).toEqual({
			status: "acknowledged",
		});
		await expect(
			reopened.store.append(
				RELEASE_RECOVERY_STREAM,
				[{ type: "release.RestoreActivated", data: {} }],
				{ ...append, expectedSeq: 1 },
			),
		).rejects.toThrow();
		await expect(
			reopened.store.append(
				RELEASE_RECOVERY_STREAM,
				[{ type: "release.RecoveryObserved", data: {} }],
				{ ...append, expectedSeq: 1, fenceToken: result.generation },
			),
		).resolves.toMatchObject({ appended: [{ seq: 2 }] });
	} finally {
		await reopened.close();
	}
}
async function local(run: (directory: string) => Promise<void>) {
	const directory = await mkdtemp(join(tmpdir(), "release-restore-"));
	try {
		await run(directory);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

it(
	"restores 1000 SQLite operations with every receipt, approval and fencing transition",
	{ timeout: 900000 },
	async () =>
		local(async (directory) => {
			const path = join(directory, "source.db");
			const opened = await openCdStore({ backend: "sqlite", path }, ctx);
			try {
				await seedSqlite(opened.store);
			} finally {
				await opened.close();
			}
			async function seedSqlite(store: DurableEventStore) {
				const sent = await seed(store);
				const artifacts = await retained(directory);
				const backupPath = join(directory, "backup.db");
				await backupSqliteJournal(path, backupPath);
				await expect(backupSqliteJournal(backupPath, path)).rejects.toThrow();
				await verify(
					store,
					{
						backend: "sqlite",
						backupPath,
						path: join(directory, "restored.db"),
					},
					artifacts,
					sent,
				);
			}
		}),
);

async function retained(directory: string) {
	const catalog = await openCdStore(
		{ backend: "sqlite", path: join(directory, "objects.db") },
		ctx,
	);
	try {
		const artifacts = createArtifactStore(
			{ backend: "filesystem", root: join(directory, "blobs") },
			{ tenant: ctx.tenant, store: catalog.store, now: ctx.now },
		);
		await artifacts.put(
			object,
			{
				kind: ArtifactKind.PACKAGE,
				name: "content",
				mediaType: "application/octet-stream",
			},
			ctx,
		);
		return artifacts;
	} finally {
		await catalog.close();
	}
}

it("blocks stale, damaged and incomplete restores before receipt reconciliation", async () =>
	local(async (directory) => {
		const path = join(directory, "source.db");
		const opened = await openCdStore({ backend: "sqlite", path }, ctx);
		try {
			const bindings = recovery(new Map(), await retained(directory));
			const { store } = opened;
			await store.append(
				"camp",
				[
					{ type: "env.Promoted", data: { version: "2.3.0", digest: content } },
					{
						type: "freight.Approved",
						data: { version: "2.4.0", expiresAt: now + 60000 },
					},
				],
				append,
			);
			const backupPath = join(directory, "stale.db");
			await store.append(
				"pending",
				[
					{
						type: "release.OperationKeyBound",
						data: { operationId: content, requestDigest: content },
					},
				],
				append,
			);
			await backupSqliteJournal(path, backupPath);
			const previous = await captureReleaseSnapshot(
				store,
				1n,
				bindings.project,
				ctx,
			);
			await store.append(
				"tail",
				[{ type: "release.OperationIntent", data: {} }],
				append,
			);
			const latest = await captureReleaseSnapshot(
				store,
				1n,
				bindings.project,
				ctx,
			);
			let reconciled = false;
			const attempt = (
				snapshot = previous,
				changes: Partial<RestoreBindings> = {},
			) =>
				restoreReleaseJournal(
					snapshot,
					{
						backend: "sqlite",
						path: join(directory, randomUUID()),
						backupPath,
					},
					{
						...bindings,
						...changes,
						reconcile: async () => {
							reconciled = true;
							return { accepted: 0, pending: 0 };
						},
					},
					ctx,
				);
			await expect(attempt(latest)).rejects.toThrow(/stale/);
			await expect(attempt({ ...previous, history: content })).rejects.toThrow(
				/stale/,
			);
			await expect(
				attempt(previous, { artifacts: { get: async () => undefined } }),
			).rejects.toThrow(/content/);
			await expect(
				attempt(previous, {
					artifacts: { get: async () => Buffer.from("bad") },
				}),
			).rejects.toThrow(/content/);
			const grant = await bindings.authority(ctx);
			for (const invalid of [
				{ activeWriters: 2 },
				{ expiresAtMs: now },
				{ generation: 1n },
			])
				await expect(
					attempt(previous, {
						authority: async () => ({ ...grant, ...invalid }),
					}),
				).rejects.toThrow(/authority/);
			await store.append(
				"unknown",
				[{ type: "release.OperationIntent", v: 2, data: {} }],
				append,
			);
			await expect(
				captureReleaseSnapshot(store, 1n, bindings.project, ctx),
			).rejects.toThrow(/incompatible/);
			expect(reconciled).toBe(false);
			await expect(attempt()).rejects.toThrow(/receipts/);
		} finally {
			await opened.close();
		}
	}));

const admin = process.env.HOBO_TEST_POSTGRES_URL;
if (admin)
	it(
		"restores 1000 PostgreSQL operations from a verified fleet backup into an empty standby",
		{ timeout: 900000 },
		async () =>
			local(async (directory) => {
				const base = new URL(admin);
				if (!["127.0.0.1", "localhost", "[::1]"].includes(base.hostname))
					throw new Error("isolated loopback PostgreSQL required");
				const client = new pg.Client({ connectionString: admin });
				await client.connect();
				const names: string[] = [];
				const member = async (id: string): Promise<PostgresFleetMember> => {
					const name = `hobo_restore_${randomUUID().replaceAll("-", "")}`;
					await client.query(`CREATE DATABASE ${name}`);
					names.push(name);
					const url = new URL(base);
					url.pathname = `/${name}`;
					return { id, connectionString: url.toString() };
				};
				try {
					const a = await member("source"),
						b = await member("target"),
						w = await member("witness");
					let clock = now;
					let standbyOnline = true;
					const fleet = createPostgresFleetEventStore({
						pool(member, schema) {
							const pool = new pg.Pool({
								connectionString: member.connectionString,
								max: 4,
								options: `-c search_path=${schema}`,
							});
							return {
								async connect() {
									if (member.id === b.id && !standbyOnline)
										throw Object.assign(new Error("isolated standby"), {
											code: "ECONNREFUSED",
										});
									return pool.connect();
								},
								end: () => pool.end(),
							};
						},
						members: [a, b],
						witnesses: [w],
						plan: continuityFleetPlan({
							tier: "standard",
							onLoss: "restore",
							recoveryPointMs: 3600000,
							failoverAfterMs: 1000,
							standbys: 1,
							migration: "on-failure",
							backupEveryMs: 60000,
							backupsKept: 2,
						}),
						leaseMs: 0,
						graceMs: 0,
						decidedBy: "cd-restore",
						now: () => clock,
					});
					try {
						expect((await fleet.tick()).assignment?.active).toBe(a.id);
						const source = await openCdStore(
							{
								backend: "postgres",
								url: a.connectionString,
								poolSize: 2,
								statementTimeoutMs: 30000,
								minMajorVersion: 16,
							},
							ctx,
						);
						try {
							const sent = await seed(source.store);
							clock += 61000;
							standbyOnline = false;
							const taken = (await fleet.tick()).backup;
							standbyOnline = true;
							if (taken?.kind !== "taken")
								throw new Error("fleet backup failed");
							await verify(
								fleet,
								{
									backend: "postgres",
									member: b,
									fleet,
									backupName: taken.backup.name,
								},
								await retained(directory),
								sent,
							);
						} finally {
							await source.close();
						}
					} finally {
						await fleet.end();
					}
				} finally {
					try {
						for (const name of names)
							await client.query(
								`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`,
							);
					} finally {
						await client.end();
					}
				}
			}),
	);
