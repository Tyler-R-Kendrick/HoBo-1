import { openSqlite } from "@hobo/core/sqlite";
import { describe, expect, it } from "vitest";
import { planCompose } from "../src/release/compose.js";
import {
	previewReleaseCleanup,
	readReleaseProgress,
	reconcileRelease,
} from "../src/release/reconcile.js";
import { openReleaseStation } from "../src/release/station.js";
import {
	composeAuthority,
	composeSource,
	releaseImage,
} from "./support/compose-app.js";

import { releaseControllerFixture as station } from "./support/release-controller.js";

describe("private release journal", () => {
	it("recovers after every journal and host transition including lost publication acknowledgement", async () => {
		const baseline = station();
		await baseline.apply();
		for (let n = 1; n <= baseline.steps(); n++) {
			const lane = station();
			lane.at(n);
			await expect(lane.apply()).rejects.toThrow("interrupted");
			await expect(lane.apply()).resolves.toBe("published");
			expect(lane.created.size).toBe(4);
			expect(lane.history.get(lane.active() ?? "")?.length).toBe(10);
			await expect(lane.apply()).resolves.toBe("published");
			expect(lane.created.size).toBe(4);
		}
	});
	it("keeps failed candidates private and compensates only the candidate, retaining durable resources", async () => {
		const app = station();
		app.unhealthy("database");
		await expect(app.apply()).rejects.toThrow("database");
		expect(app.active()).toBeNull();
		expect(app.created.size).toBe(2);
		const live = station();
		await live.apply();
		const first = live.active();
		live.source.services.web.image = releaseImage("web", "b");
		live.unhealthy("web");
		await expect(live.apply("two", first)).rejects.toThrow("web");
		expect(live.active()).toBe(first);
		await expect(live.apply("two", first, "abort")).resolves.toBe("removed");
		expect(live.created.size).toBe(4);
		expect(live.released.size).toBe(2);
		expect(live.created.has("store_files")).toBe(true);
		await expect(live.apply("two", first)).rejects.toThrow("fresh generation");
		const report = previewReleaseCleanup(
			planCompose(JSON.stringify(live.source), composeAuthority),
		);
		expect(report.retained.length).toBe(1);
		expect(report.external).toEqual(["owner://STORAGE"]);
		expect(report.residualCharges).toMatch(/volume/);
	});
	it("recovers after every stop and cleanup interruption without deleting data", async () => {
		const baseline = station();
		await baseline.apply();
		const deployed = baseline.steps();
		await baseline.apply("one", baseline.active(), "stop");
		for (let n = deployed + 1; n <= baseline.steps(); n++) {
			const lane = station();
			await lane.apply();
			const active = lane.active();
			lane.at(n);
			await expect(lane.apply("one", active, "stop")).rejects.toThrow(
				"interrupted",
			);
			await expect(lane.apply("one", active, "stop")).resolves.toBe("removed");
			expect(lane.active()).toBeNull();
			expect([...lane.created]).toEqual(["store_files"]);
		}
	});
	it("fences replays across a lost publication and every subsequent stop interruption", async () => {
		const complete = station();
		await complete.apply();
		const lostPublication = complete.steps() - 1;
		const interrupted = async () => {
			const app = station();
			app.at(lostPublication);
			await expect(app.apply()).rejects.toThrow("interrupted");
			const active = app.active();
			if (!active) throw new Error("no live release");
			return { app, stop: () => app.apply("one", active, "stop") };
		};
		const baseline = await interrupted();
		await baseline.stop();
		for (let at = lostPublication + 1; at <= baseline.app.steps(); at++) {
			const { app, stop } = await interrupted();
			app.at(at);
			await expect(stop()).rejects.toThrow("interrupted");
			const active = app.active();
			if (active) {
				const progress = await readReleaseProgress(
					app.controller,
					JSON.stringify(app.source),
					composeAuthority,
					"one",
				);
				expect(
					progress.resources.filter((r) => r.state === "removing"),
				).toHaveLength(1);
			}
			await expect(app.apply()).rejects.toThrow("fresh generation");
			expect(app.active()).toBe(active);
			await expect(stop()).resolves.toBe("removed");
			await expect(stop()).resolves.toBe("removed");
			expect(app.active()).toBeNull();
			expect([...app.created]).toEqual(["store_files"]);
			expect(app.history).toEqual(baseline.app.history);
			expect(app.released).toEqual(baseline.app.released);
		}
	});
	it("fences a healthy retry when abort loses the first removal acknowledgement", async () => {
		const app = station();
		app.unhealthy("web");
		await expect(app.apply()).rejects.toThrow("private probe");
		const discard = app.controller.driver.removeOwned;
		app.controller.driver.removeOwned = async (...args) => {
			await discard(...args);
			throw new Error("lost cleanup acknowledgement");
		};
		await expect(app.apply("one", null, "abort")).rejects.toThrow(
			"lost cleanup",
		);
		app.controller.driver.removeOwned = discard;
		app.unhealthy("");
		await expect(app.apply()).rejects.toThrow("fresh generation");
		await expect(app.apply("one", null, "abort")).resolves.toBe("removed");
		expect([...app.created]).toEqual(["store_files"]);
	});
	it("accepts earlier cleanup histories and checks intent ownership before resuming", async () => {
		const app = station();
		await app.apply();
		const active = app.active();
		if (!active) throw new Error("no active generation");
		await app.apply("one", active, "stop");
		const history = app.history.get(active);
		if (!history) throw new Error("no recorded history");
		const legacy = history
			.filter((e) => e.type !== "resource.Destroying")
			.map((e, index) => ({ ...e, seq: index + 1 }));
		app.history.set(active, legacy);
		await expect(app.apply("one", active, "stop")).resolves.toBe("removed");
		const intent = history.findIndex((e) => e.type === "resource.Destroying");
		const event = history[intent];
		app.history.set(active, [
			...history.slice(0, intent),
			{ ...event, data: { ...event.data, operationGeneration: "different" } },
		]);
		await expect(app.apply("one", active, "stop")).rejects.toThrow(
			"cleanup intent",
		);
	});
	it("rejects stale and revoked approvals and overlapping writers", async () => {
		const app = station();
		const digest = planCompose(
			JSON.stringify(app.source),
			composeAuthority,
		).planHash;
		app.source.services.web.image = releaseImage("web", "f");
		await expect(app.apply("one", null, "apply", digest)).rejects.toThrow(
			"Review",
		);
		app.deny();
		await expect(app.apply()).rejects.toThrow("approval");
		expect(app.created.size).toBe(0);
		const concurrent = station();
		const outcomes = await Promise.allSettled([
			concurrent.apply(),
			concurrent.apply(),
		]);
		expect(outcomes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(concurrent.created.size).toBe(4);
	});
});

it("publishes atomically and fences stale writers across station reopens", async () => {
	const app = station();
	const db = openSqlite(":memory:");
	const source = JSON.stringify(app.source);
	const review = planCompose(source, composeAuthority);
	let webProbes = 0;
	db.exec(
		"CREATE TABLE containers(service TEXT,owner TEXT,PRIMARY KEY(service,owner))",
	);
	const open = () =>
		openReleaseStation(db, review, {
			prepare(resource, owner) {
				db.prepare("INSERT INTO containers VALUES(?,?)").run(
					resource.name,
					owner,
				);
				return true;
			},
			probe(resource) {
				return resource.name !== "web" || ++webProbes !== 2;
			},
			discard(resource, owner) {
				db.prepare("DELETE FROM containers WHERE service=? AND owner=?").run(
					resource.name,
					owner,
				);
				return true;
			},
		});
	try {
		const first = open();
		const controller = { ...app.controller, driver: first.driver };
		const approval = {
			planHash: review.planHash,
			generation: "blue",
			expectedPublication: null,
		};
		await expect(
			reconcileRelease(controller, source, composeAuthority, approval),
		).rejects.toThrow("health");
		expect(first.route(8080)).toBeNull();
		const resumed = { ...controller, driver: open().driver };
		await expect(
			reconcileRelease(resumed, source, composeAuthority, approval),
		).resolves.toBe("published");
		const progress = await readReleaseProgress(
			resumed,
			source,
			composeAuthority,
			"blue",
		);
		expect(progress.publicationRecorded).toBe(true);
		expect(first.route(8080)).toEqual({
			attempt: progress.attempt,
			service: "web",
			target: 80,
		});
		await expect(
			first.driver.unpublish(review.deploymentId, progress.attempt, 1n),
		).rejects.toThrow("writer");
		await reconcileRelease(
			resumed,
			source,
			composeAuthority,
			{ ...approval, expectedPublication: progress.attempt },
			"stop",
		);
		expect(first.route(8080)).toBeNull();
		expect(db.prepare("SELECT service FROM containers").all()).toEqual([
			{ service: "store_files" },
		]);
		const stopped = await readReleaseProgress(
			resumed,
			source,
			composeAuthority,
			"blue",
		);
		expect(stopped.resources.find((r) => r.id === "store_files")?.state).toBe(
			"retained",
		);
	} finally {
		db.close();
	}
});

it("denies a malformed journal and does not report a degraded active service as healthy", async () => {
	const live = station();
	await live.apply();
	live.unhealthy("database");
	await expect(live.apply()).rejects.toThrow("active probe");
	const journal = live.history.get(live.active() ?? "");
	if (!journal) throw new Error("no history");
	journal[1] = {
		...journal[1],
		data: {
			deploymentId: "north:demo:local",
			resourceId: "store_files",
			execId: "wrong",
		},
	};
	await expect(live.apply()).rejects.toThrow("execution");
});

it("requires current health to acknowledge a lost publication and allows a degraded one to be stopped", async () => {
	const baseline = station();
	await baseline.apply();
	for (const restore of [false, true]) {
		const lane = station();
		lane.at(baseline.steps() - 1);
		await expect(lane.apply()).rejects.toThrow("interrupted");
		const key = lane.active();
		if (!key) throw new Error("expected swap");
		lane.unhealthy("database");
		await expect(lane.apply()).rejects.toThrow("active probe");
		expect(lane.history.get(key)).toHaveLength(9);
		if (restore) {
			lane.unhealthy("");
			await expect(lane.apply()).resolves.toBe("published");
			expect(lane.history.get(key)).toHaveLength(10);
		}
		await expect(lane.apply("one", key, "stop")).resolves.toBe("removed");
		expect(lane.active()).toBeNull();
	}
});

it("keeps the newer writer fence even when a station effect rolls back", async () => {
	const db = openSqlite(":memory:");
	try {
		const review = planCompose(
			JSON.stringify(composeSource()),
			composeAuthority,
		);
		const station = openReleaseStation(db, review, {
			prepare() {
				db.exec("CREATE TABLE unexpected(x)");
				throw new Error("host refusal");
			},
			probe: () => true,
			discard: () => true,
		});
		const id = `release:${review.deploymentId}:candidate`;
		await expect(
			station.driver.ensurePrivate(review.plan.resources[0], id, 8n),
		).rejects.toThrow("writer");
		await expect(
			station.driver.publication(review.deploymentId, 7n),
		).rejects.toThrow("writer");
		await expect(
			station.driver.publication(review.deploymentId, 8n),
		).resolves.toBeNull();
		expect(
			db
				.prepare("SELECT name FROM sqlite_master WHERE name='unexpected'")
				.all(),
		).toEqual([]);
	} finally {
		db.close();
	}
});

it("claims only the reviewed journal key and refuses stale, expired or released leases", async () => {
	const db = openSqlite(":memory:");
	try {
		const review = planCompose(
			JSON.stringify(composeSource()),
			composeAuthority,
		);
		const host = openReleaseStation(db, review, {
			prepare: () => true,
			probe: () => true,
			discard: () => true,
		});
		let instant = Date.parse("2026-01-01T12:00:00Z");
		let count = 0n;
		const journal = {
			acquireActorLease({ key, holderId }: { key: string; holderId: string }) {
				return {
					key,
					holderId,
					fenceToken: ++count,
					expiresAt: new Date(instant + 30000).toISOString(),
				};
			},
			releaseActorLease() {},
		};
		const leases = host.releaseLeases(journal, {
			now: () => new Date(instant).toISOString(),
		});
		const key = `release:${review.deploymentId}`;
		const id = { holderId: "cli" };
		await expect(leases.acquire("other", id)).rejects.toThrow("writer");
		const lease = await leases.acquire(key, id);
		await lease.revalidate();
		instant += 30000;
		await expect(lease.revalidate()).rejects.toThrow("writer");
		const newer = await leases.acquire(key, id);
		expect(newer.fenceToken).toBe(2n);
		await expect(
			host.driver.publication(review.deploymentId, 1n),
		).rejects.toThrow("writer");
		await newer.release();
		await expect(newer.revalidate()).rejects.toThrow("writer");
		const rewind = await leases.acquire(key, id);
		instant--;
		await expect(rewind.revalidate()).rejects.toThrow("writer");
		await rewind.release();
	} finally {
		db.close();
	}
});
