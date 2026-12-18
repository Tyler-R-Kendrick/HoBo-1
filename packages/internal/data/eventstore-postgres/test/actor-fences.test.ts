import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createDurableLifecycleGate } from "@hobo/core";
import { expect, it } from "vitest";
import { createPgPool, type PgPoolLike } from "../src/index.js";
import {
	adminQuery,
	collect,
	describeLive,
	freshSchema,
	liveStore,
	OPTS,
	POSTGRES_URL,
} from "./support/live.js";

const TS_SOURCE_LOADER = createRequire(import.meta.url).resolve(
	"@hobo/testing-contract-harness/ts-source-loader",
);

describeLive("shared PostgreSQL actor leases", () => {
	it("does not create a protected stream for an empty append without a lease", async () => {
		const store = liveStore({ protectedActorStreamPrefixes: ["deployment:"] });
		const streamId = "deployment:empty";
		await store.ready();
		expect(await store.loadStreamHead(streamId)).toBeUndefined();
		const result = await store.append(streamId, [], {
			...OPTS,
			expectedSeq: 0,
		});
		expect(result.appended).toEqual([]);
		expect(result.deduped).toEqual([]);
		expect(await store.loadStreamHead(streamId)).toBeUndefined();
	});

	it("requires the current lease fence before a fold may append a quarantine marker", async () => {
		const schema = freshSchema();
		const owner = liveStore({
			schema,
			protectedActorStreamPrefixes: ["deployment:"],
		});
		const observer = liveStore({ schema });
		const oldLease = await owner.actorLeaseHost.acquire("deployment:poison", {
			holderId: "old-owner",
		});
		await owner.append(oldLease.key, [{ type: "test.Poison" }], {
			...OPTS,
			expectedSeq: 0,
			fenceToken: oldLease.fenceToken,
		});
		const handlers = {
			"test.Poison": () => {
				throw new Error("poison");
			},
		};
		await expect(
			observer.fold(oldLease.key, { initialState: {}, handlers }),
		).rejects.toMatchObject({ code: "MISSING_FENCE" });
		expect(await collect(observer.read(oldLease.key))).toHaveLength(1);
		await oldLease.release();
		const newLease = await owner.actorLeaseHost.acquire(oldLease.key, {
			holderId: "new-owner",
		});
		await expect(
			observer.fold(oldLease.key, {
				initialState: {},
				handlers,
				fenceToken: oldLease.fenceToken,
			}),
		).rejects.toMatchObject({ code: "STALE_FENCE" });
		expect(await collect(observer.read(oldLease.key))).toHaveLength(1);
		const result = await owner.fold(oldLease.key, {
			initialState: {},
			handlers,
			fenceToken: newLease.fenceToken,
		});
		expect(result.quarantined).toHaveLength(1);
		expect(await collect(observer.read(oldLease.key))).toHaveLength(2);
		await newLease.release();
	});

	it("does not copy a legacy fenced stream's epoch into quarantine writes", async () => {
		const store = liveStore();
		await store.append("legacy:poison", [{ type: "test.Poison" }], {
			...OPTS,
			expectedSeq: 0,
			fenceToken: 7n,
		});
		const handlers = {
			"test.Poison": () => {
				throw new Error("poison");
			},
		};
		await expect(
			store.fold("legacy:poison", { initialState: {}, handlers }),
		).rejects.toMatchObject({ code: "MISSING_FENCE" });
		expect(await collect(store.read("legacy:poison"))).toHaveLength(1);
		const result = await store.fold("legacy:poison", {
			initialState: {},
			handlers,
			fenceToken: 7n,
		});
		expect(result.quarantined).toHaveLength(1);
	});

	it("writes lifecycle checkpoints under the active PostgreSQL lease", async () => {
		const store = liveStore({
			protectedActorStreamPrefixes: ["hosting-lifecycle-gate:"],
		});
		await store.ready();
		const gate = createDurableLifecycleGate({
			scope: {
				tenantId: "tenant",
				app: "ci",
				serviceId: "relay",
				incarnationId: "fleet-1",
			},
			store,
			actorHost: store.actorLeaseHost,
			actor: { kind: "service", id: "relay" },
			nowMs: Date.now,
			authorize: async () => {},
			verifyDrained: async ({ scopeDigest, fenceId }) => ({
				scopeDigest,
				fenceId,
				queuesDrained: true,
				sandboxesDrained: true,
				evidenceRef: "provider:drained",
				observedAtMs: Date.now(),
				expiresAtMs: Date.now() + 60_000,
			}),
			verifyParticipantTerminated: async () => {},
		});
		await gate.initialize("deploy-1");
		for (let i = 0; i < 64; i++) {
			const participant = await gate.begin("ingress");
			await participant.finish();
		}
		expect((await store.loadSnapshot(gate.streamId))?.seq).toBe(129);
		expect((await gate.status()).participants).toHaveLength(0);
	});

	it("enforces the installed policy across stores and fences a stale writer immediately on takeover", async () => {
		const schema = freshSchema();
		const first = liveStore({
			schema,
			protectedActorStreamPrefixes: ["deployment:"],
		});
		const other = liveStore({ schema });
		await first.ready();
		await other.verifyActorStreamProtection("deployment:");
		const append = (token?: bigint) => {
			const options = { ...OPTS, expectedSeq: 0 };
			return token === undefined ? options : { ...options, fenceToken: token };
		};
		await expect(
			other.append("deployment:a", [{ type: "test.Event" }], append()),
		).rejects.toMatchObject({ code: "MISSING_FENCE" });
		await other.append("registry:other", [{ type: "test.Event" }], append());
		const lease = await first.actorLeaseHost.acquire("deployment:a", {
			holderId: "process-a",
		});
		await expect(
			other.actorLeaseHost.acquire("deployment:a", { holderId: "process-a" }),
		).rejects.toMatchObject({ failure: "lease-held" });
		await lease.revalidate();
		await lease.release();
		await expect(
			other.append(
				"deployment:a",
				[{ type: "test.Event" }],
				append(lease.fenceToken),
			),
		).rejects.toMatchObject({ code: "STALE_FENCE" });
		const next = await other.actorLeaseHost.acquire("deployment:a", {
			holderId: "process-b",
		});
		expect(next.fenceToken).toBeGreaterThan(lease.fenceToken);
		await expect(
			first.append(
				"deployment:a",
				[{ type: "test.Event" }],
				append(lease.fenceToken),
			),
		).rejects.toMatchObject({ code: "STALE_FENCE" });
		await lease.release();
		await next.revalidate();
		await other.append(
			"deployment:a",
			[{ type: "test.Event" }],
			append(next.fenceToken),
		);
		expect(await collect(other.read("deployment:a"))).toHaveLength(1);
		await next.release();
	});

	it("rejects an expired lease even before any other process takes over", async () => {
		const schema = freshSchema(),
			store = liveStore({
				schema,
				protectedActorStreamPrefixes: ["deployment:"],
			});
		const lease = await store.actorLeaseHost.acquire("deployment:expired", {
			holderId: "a",
		});
		await adminQuery(
			`UPDATE "${schema}".actor_leases SET expires_at = clock_timestamp() - INTERVAL '1 second' WHERE stream_id = $1`,
			[lease.key],
		);
		await expect(lease.revalidate()).rejects.toMatchObject({
			code: "STALE_FENCE",
		});
		await expect(
			store.append(lease.key, [{ type: "test.Event" }], {
				...OPTS,
				expectedSeq: 0,
				fenceToken: lease.fenceToken,
			}),
		).rejects.toMatchObject({ code: "STALE_FENCE" });
		const replacement = await store.actorLeaseHost.acquire(lease.key, {
			holderId: "b",
		});
		expect(replacement.fenceToken).toBeGreaterThan(lease.fenceToken);
		await replacement.release();
	});
	it("returns a committed retry after its lease expires but refuses new events", async () => {
		const schema = freshSchema(),
			store = liveStore({
				schema,
				protectedActorStreamPrefixes: ["deployment:"],
			});
		const lease = await store.actorLeaseHost.acquire("deployment:retry", {
			holderId: "a",
		});
		const options = {
			...OPTS,
			expectedSeq: 0,
			fenceToken: lease.fenceToken,
		};
		const first = await store.append(
			lease.key,
			[{ type: "test.Event", meta: { idempotencyKey: "k1" } }],
			options,
		);
		await adminQuery(
			`UPDATE "${schema}".actor_leases SET expires_at = clock_timestamp() - INTERVAL '1 second' WHERE stream_id = $1`,
			[lease.key],
		);
		const retry = await store.append(
			lease.key,
			[{ type: "test.Event", meta: { idempotencyKey: "k1" } }],
			options,
		);
		expect(retry.appended).toHaveLength(0);
		expect(retry.deduped.map((event) => event.id)).toEqual(
			first.appended.map((event) => event.id),
		);
		await expect(
			store.append(
				lease.key,
				[
					{ type: "test.Event", meta: { idempotencyKey: "k1" } },
					{ type: "test.Event", meta: { idempotencyKey: "k2" } },
				],
				options,
			),
		).rejects.toMatchObject({ code: "STALE_FENCE" });
		expect(await collect(store.read(lease.key))).toHaveLength(1);
	});
	it("rejects a protected transaction whose lease expires immediately before commit", async () => {
		const schema = freshSchema();
		const base = liveStore({
			schema,
			protectedActorStreamPrefixes: ["deployment:"],
		});
		await base.ready();
		const lease = await base.actorLeaseHost.acquire("deployment:late-commit", {
			holderId: "original",
		});
		const pool = createPgPool(base.config);
		let expiresBeforeCommit = true;
		const wrapped: PgPoolLike = {
			async connect() {
				const client = await pool.connect();
				let protectedWrite = false;
				return {
					async query(sql, values) {
						if (
							sql.includes("INSERT INTO") &&
							sql.includes(".actor_commit_checks")
						)
							protectedWrite = true;
						if (protectedWrite && expiresBeforeCommit && sql === "COMMIT") {
							expiresBeforeCommit = false;
							await adminQuery(
								`UPDATE "${schema}".actor_leases SET expires_at = clock_timestamp() - INTERVAL '1 second' WHERE stream_id = $1`,
								[lease.key],
							);
						}
						return client.query(sql, values);
					},
					release: (destroy) => client.release(destroy),
				};
			},
			end: () => pool.end(),
		};
		const delayed = liveStore({ schema, pool: wrapped });
		try {
			await expect(
				delayed.append(lease.key, [{ type: "test.Event" }], {
					...OPTS,
					expectedSeq: 0,
					fenceToken: lease.fenceToken,
				}),
			).rejects.toMatchObject({ code: "STALE_FENCE" });
			expect(await collect(base.read(lease.key))).toHaveLength(0);
			const replacement = await base.actorLeaseHost.acquire(lease.key, {
				holderId: "replacement",
			});
			await base.append(lease.key, [{ type: "test.Event" }], {
				...OPTS,
				expectedSeq: 0,
				fenceToken: replacement.fenceToken,
			});
			expect(await collect(base.read(lease.key))).toHaveLength(1);
			await replacement.release();
		} finally {
			await pool.end();
		}
	});

	it("keeps the protection policy durable and refuses a conflicting configuration", async () => {
		const schema = freshSchema(),
			store = liveStore({
				schema,
				protectedActorStreamPrefixes: ["deployment:"],
			});
		await store.ready();
		const restarted = liveStore({ schema });
		await restarted.verifyActorStreamProtection("deployment:");
		await expect(
			restarted.verifyActorStreamProtection("other:"),
		).rejects.toMatchObject({ failure: "invalid-config" });
		await expect(
			liveStore({
				schema,
				protectedActorStreamPrefixes: ["different:"],
			}).ready(),
		).rejects.toMatchObject({ failure: "invalid-config" });
	});

	it("atomically adds protection and refuses later policy downgrades", async () => {
		const schema = freshSchema();
		const old = liveStore({
			schema,
			protectedActorStreamPrefixes: ["deployment:"],
		});
		await old.ready();
		const upgraded = liveStore({
			schema,
			protectedActorStreamPrefixes: [
				"deployment:",
				"hosting-transition:",
				"hosting-native-scope:",
			],
		});
		await upgraded.ready();
		await expect(
			old.append("hosting-transition:tenant:t", [{ type: "test.Unfenced" }], {
				...OPTS,
				expectedSeq: 0,
				fenceToken: 1n,
			}),
		).rejects.toThrow();
		const lease = await upgraded.actorLeaseHost.acquire(
			"hosting-transition:tenant:t",
			{ holderId: "new-owner" },
		);
		await upgraded.append(lease.key, [{ type: "test.Fenced" }], {
			...OPTS,
			expectedSeq: 0,
			fenceToken: lease.fenceToken,
		});
		await lease.release();
		await expect(
			liveStore({
				schema,
				protectedActorStreamPrefixes: ["deployment:"],
			}).ready(),
		).rejects.toMatchObject({ failure: "invalid-config" });
		await upgraded.verifyActorStreamProtection("hosting-native-scope:");
	});

	it("allows exactly one concurrent claimant across separate connections", async () => {
		const schema = freshSchema();
		const first = liveStore({
			schema,
			protectedActorStreamPrefixes: ["deployment:"],
		});
		await first.ready();
		const second = liveStore({ schema });
		const grants = await Promise.allSettled([
			first.actorLeaseHost.acquire("deployment:race", { holderId: "a" }),
			second.actorLeaseHost.acquire("deployment:race", { holderId: "b" }),
		]);
		const winners = grants.filter((result) => result.status === "fulfilled");
		const losers = grants.filter((result) => result.status === "rejected");
		expect(winners).toHaveLength(1);
		expect(losers).toHaveLength(1);
		const winner = winners[0];
		if (winner?.status !== "fulfilled") throw new Error("missing winner");
		await winner.value.release();
	});

	it("does not repeat an acquisition after its commit response is lost", async () => {
		const schema = freshSchema();
		const base = liveStore({
			schema,
			protectedActorStreamPrefixes: ["deployment:"],
		});
		await base.ready();
		const pool = createPgPool(base.config);
		let loseCommit = true;
		const wrapped: PgPoolLike = {
			async connect() {
				const client = await pool.connect();
				let isLease = false;
				return {
					async query(sql, values) {
						if (sql.includes("INSERT INTO") && sql.includes(".actor_leases"))
							isLease = true;
						const result = await client.query(sql, values);
						if (isLease && loseCommit && sql === "COMMIT") {
							loseCommit = false;
							throw new Error("simulated lost commit response");
						}
						return result;
					},
					release: (destroy) => client.release(destroy),
				};
			},
			end: () => pool.end(),
		};
		const uncertain = liveStore({ schema, pool: wrapped });
		try {
			await expect(
				uncertain.actorLeaseHost.acquire("deployment:ambiguous", {
					holderId: "a",
				}),
			).rejects.toThrow();
			await expect(
				base.actorLeaseHost.acquire("deployment:ambiguous", { holderId: "b" }),
			).rejects.toMatchObject({ failure: "lease-held" });
			await adminQuery(
				`UPDATE "${schema}".actor_leases SET expires_at = clock_timestamp() - INTERVAL '1 second' WHERE stream_id = $1`,
				["deployment:ambiguous"],
			);
			const next = await base.actorLeaseHost.acquire("deployment:ambiguous", {
				holderId: "b",
			});
			expect(next.fenceToken).toBe(2n);
			await next.release();
		} finally {
			await pool.end();
		}
	});

	it("refuses a stale holder's snapshot on a protected stream after the lease moves", async () => {
		const schema = freshSchema(),
			store = liveStore({
				schema,
				protectedActorStreamPrefixes: ["deployment:"],
			});
		const key = "deployment:snap";
		const a = await store.actorLeaseHost.acquire(key, { holderId: "a" });
		await store.append(key, [{ type: "test.Event" }], {
			...OPTS,
			expectedSeq: 0,
			fenceToken: a.fenceToken,
		});
		await store.snapshot(key, { by: "a" }, 1, { fenceToken: a.fenceToken });
		await expect(store.snapshot(key, { by: "anon" }, 1)).rejects.toMatchObject({
			code: "MISSING_FENCE",
		});
		await adminQuery(
			`UPDATE "${schema}".actor_leases SET expires_at = clock_timestamp() - INTERVAL '1 second' WHERE stream_id = $1`,
			[key],
		);
		const b = await store.actorLeaseHost.acquire(key, { holderId: "b" });
		await store.snapshot(key, { by: "b" }, 1, { fenceToken: b.fenceToken });
		await expect(
			store.snapshot(key, { by: "stale-a" }, 1, { fenceToken: a.fenceToken }),
		).rejects.toMatchObject({ code: "STALE_FENCE" });
		expect(await store.loadSnapshot(key)).toMatchObject({
			seq: 1,
			state: { by: "b" },
		});
		await b.release();
		await expect(
			store.snapshot(key, { by: "late-b" }, 1, { fenceToken: b.fenceToken }),
		).rejects.toMatchObject({ code: "STALE_FENCE" });
		await store.snapshot("registry:snap", { free: true }, 0);
	});

	it("recovers after a process dies while holding a lease", async () => {
		const schema = freshSchema(),
			store = liveStore({
				schema,
				protectedActorStreamPrefixes: ["deployment:"],
			});
		await store.ready();
		const child = spawn(
			process.execPath,
			[
				"--experimental-transform-types",
				"--import",
				TS_SOURCE_LOADER,
				fileURLToPath(
					new URL("./support/actor-lease-crasher.ts", import.meta.url),
				),
			],
			{
				cwd: fileURLToPath(new URL("..", import.meta.url)),
				env: {
					...process.env,
					HOBO_TEST_POSTGRES_URL: POSTGRES_URL,
					HOBO_ACTOR_TEST_SCHEMA: schema,
				},
				stdio: ["ignore", "pipe", "inherit"],
			},
		);
		const granted = new Promise<void>((resolve, reject) => {
			child.once("error", reject);
			child.stdout.once("data", () => resolve());
			child.once("exit", (code) => {
				if (code !== null && code !== 0)
					reject(new Error("lease child exited"));
			});
		});
		try {
			await granted;
			child.kill("SIGKILL");
			await new Promise<void>((resolve) => child.once("exit", () => resolve()));
			await expect(
				store.actorLeaseHost.acquire("deployment:crash", {
					holderId: "restart",
				}),
			).rejects.toMatchObject({ failure: "lease-held" });
			await adminQuery(
				`UPDATE "${schema}".actor_leases SET expires_at = clock_timestamp() - INTERVAL '1 second' WHERE stream_id = $1`,
				["deployment:crash"],
			);
			const next = await store.actorLeaseHost.acquire("deployment:crash", {
				holderId: "restart",
			});
			expect(next.fenceToken).toBe(2n);
			await expect(
				store.append("deployment:crash", [{ type: "test.Event" }], {
					...OPTS,
					expectedSeq: 0,
					fenceToken: 1n,
				}),
			).rejects.toMatchObject({ code: "STALE_FENCE" });
			await store.append("deployment:crash", [{ type: "test.Event" }], {
				...OPTS,
				expectedSeq: 0,
				fenceToken: next.fenceToken,
			});
			await next.release();
		} finally {
			child.kill("SIGKILL");
		}
	});
});
