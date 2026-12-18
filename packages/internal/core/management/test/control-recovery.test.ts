import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { expect, it } from "vitest";
import { createControlRecovery } from "../src/control-recovery.js";

const resources = ["provider/a/service-2", "provider/a/schedule-1"];
const policy = "a".repeat(64);
const open = (base: string, host: string) =>
	createRuntimeLocalEventStore({
		dataDir: join(base, host),
		dbPath: join(base, "independent.sqlite"),
		clock: createManualClock("2026-08-25T00:00:00.000Z"),
	});

it("loses a host after enqueue, refuses untrusted state and resumes once from the surviving journal", async () => {
	const base = mkdtempSync(join(tmpdir(), "hobo-recovery-"));
	const service = join(base, "running-service");
	writeFileSync(service, "unchanged");
	const identity = statSync(service).ino;
	const material = "not-for-export";
	const authorize = async () => {
		if (
			statSync(service).ino !== identity ||
			readFileSync(service, "utf8") !== "unchanged"
		)
			throw new Error(material);
		return resources;
	};
	try {
		const before = open(base, "original");
		const owner = createControlRecovery(before, "tenant", "project", authorize);
		const snapshot = await (async () => {
			try {
				const writer = await owner.initialize("old", resources, policy, "1");
				await writer.queue("monday", resources[0], "2");
				return await owner.checkpoint();
			} finally {
				before.close();
			}
		})();
		expect(snapshot.report).not.toContain(material);
		rmSync(join(base, "original"), { recursive: true });
		const started = performance.now();
		const host = open(base, "replacement");
		try {
			const replacement = createControlRecovery(
				host,
				"tenant",
				"project",
				authorize,
			);
			const refused = createControlRecovery(
				host,
				"tenant",
				"project",
				async () => {
					throw new Error(material);
				},
			);
			const drift = createControlRecovery(
				host,
				"tenant",
				"project",
				async () => ["provider/a/different"],
			);
			const gap = createControlRecovery(
				{
					...host,
					async *read(streamId: string) {
						for await (const event of host.read(streamId))
							if (event.seq !== 1) yield event;
					},
				},
				"tenant",
				"project",
				authorize,
			);
			for (const service of [refused, drift, gap]) {
				const result = await service.recover(
					"new",
					snapshot.report,
					snapshot.digest,
				);
				expect(result.mode).toBe("read-only");
				expect(JSON.stringify(result)).not.toContain(material);
			}
			expect(
				(
					await replacement.recover(
						"new",
						`${snapshot.report}!`,
						snapshot.digest,
					)
				).mode,
			).toBe("read-only");
			expect(
				(await replacement.recover("new", snapshot.report, "0".repeat(64)))
					.mode,
			).toBe("read-only");
			expect(await replacement.checkpoint()).toEqual(snapshot);
			const live = await replacement.recover(
				"new",
				snapshot.report,
				snapshot.digest,
			);
			if (live.mode !== "attached") throw new Error(live.reason);
			const elapsed = Math.ceil(performance.now() - started);
			expect(live.revision).toBe(3);
			expect(live.pending).toEqual(["monday"]);
			expect(live.cursor).toBe("2");
			expect(live.resources).toEqual([...resources].sort());
			expect(
				(await replacement.recover("late", snapshot.report, snapshot.digest))
					.mode,
			).toBe("read-only");
			const claims = await Promise.allSettled([
				live.writer.dispatch("monday"),
				live.writer.dispatch("monday"),
			]);
			expect(claims.filter((c) => c.status === "fulfilled")).toHaveLength(1);
			await expect(live.writer.dispatch("monday")).rejects.toThrow(
				"not pending",
			);
			await expect(
				live.writer.queue("monday", resources[0], "3"),
			).rejects.toThrow("repeated");
			const lease = {
				queueName: live.writer.queueName,
				maxMessages: 2,
				visibilityTimeoutMs: 2000,
				leaseId: "worker",
				leaseFence: 1n,
			};
			const tasks = host.journal().leaseMessages(lease);
			expect(tasks).toHaveLength(1);
			const task = tasks[0];
			const output = join(base, task.idempotencyKey);
			writeFileSync(output, JSON.stringify(task.body), {
				flag: "wx",
				mode: 0o600,
			});
			expect(readFileSync(output, "utf8")).toBe(JSON.stringify(task.body));
			expect(task.body).toEqual({
				tenant: "tenant",
				operation: "monday",
				resource: resources[0],
				policyDigest: policy,
			});
			expect(
				host
					.journal()
					.completeMessage(
						task.messageId,
						task.leaseId,
						task.leaseFence,
						task.deliveryAttempt,
					),
			).toBe(true);
			expect(host.journal().leaseMessages(lease)).toEqual([]);
			const history = [];
			for await (const entry of host.readAll())
				history.push([entry.event.seq, entry.event.actor.id, entry.event.type]);
			expect(history).toEqual([
				[1, "old", "controller.Opened"],
				[2, "old", "controller.Queued"],
				[3, "new", "controller.Claimed"],
				[4, "new", "controller.Dispatched"],
			]);
			expect(readFileSync(service, "utf8")).toBe("unchanged");
			console.log(
				JSON.stringify({
					elapsed,
					claimMs: live.elapsedMs,
					lostEvents: 2 - (live.revision - 1),
				}),
			);
		} finally {
			host.close();
		}
	} finally {
		rmSync(base, { recursive: true, force: true });
		expect(existsSync(base)).toBe(false);
	}
});

it("excludes a stale controller and a competing replacement at the journal commit", async () => {
	const base = mkdtempSync(join(tmpdir(), "hobo-fence-"));
	const store = open(base, "authority");
	try {
		const service = createControlRecovery(
			store,
			"tenant",
			"project",
			async () => resources,
		);
		const unsupported = { ...store };
		delete unsupported.getStreamHead;
		await expect(
			createControlRecovery(
				unsupported,
				"tenant",
				"project",
				async () => resources,
			).initialize("old", resources, policy, "1"),
		).rejects.toThrow("stream heads");
		const old = await service.initialize("old", resources, policy, "1");
		const snapshot = await service.checkpoint();
		const result = await Promise.all(
			["a", "b"].map((holder) =>
				service.recover(holder, snapshot.report, snapshot.digest),
			),
		);
		expect(result.filter((r) => r.mode === "attached")).toHaveLength(1);
		await expect(old.queue("job", resources[0], "2")).rejects.toThrow(
			"Stale controller",
		);
		const head = await service.checkpoint();
		await expect(
			store.append(
				old.queueName.slice(0, -":reconcile".length),
				[{ type: "controller.Queued", data: {} }],
				{
					tenant: "tenant",
					actor: { kind: "system", id: "old" },
					expectedSeq: 2,
					fenceToken: 1n,
				},
			),
		).rejects.toThrow(/fence/i);
		expect(await service.checkpoint()).toEqual(head);
	} finally {
		store.close();
		rmSync(base, { recursive: true, force: true });
	}
});
