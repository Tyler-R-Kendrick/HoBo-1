import { expect, it } from "vitest";
import {
	openPrivateDatabase,
	openReleaseSettings,
	openReleaseStation,
	planCompose,
	privateDatabaseBindings,
	readReleaseProgress,
	reconcileRelease,
} from "../src/release/index.js";
import { composeAuthority } from "./support/compose-app.js";
import { releaseControllerFixture } from "./support/release-controller.js";
import { workerScheduleFixture } from "./support/worker-schedule.js";

it("launches a private worker, reads its commit from the only web route and tears down the release without deleting data", async () => {
	const job = workerScheduleFixture("2026-11-01T05:29Z");
	const { db } = job;
	try {
		const fixture = releaseControllerFixture();
		const source = JSON.stringify(fixture.source);
		const plan = planCompose(source, composeAuthority);
		const { deploymentId: deployment, planHash } = plan;
		const settings = openReleaseSettings(db, plan, {
			authorize: (id, hash) => id === deployment && hash === planHash,
			inspect: (id) => ({ deployment: id, version: 1 }),
		});
		const draft = settings.preview([]);
		const approved = settings.apply([], draft.digest);
		db.exec(
			"CREATE TABLE activated(service TEXT PRIMARY KEY,version INTEGER); CREATE TABLE local_host(owner TEXT,name TEXT,PRIMARY KEY(owner,name));",
		);
		settings.deliver("web", (_, revision, refs) => {
			if (revision !== approved.revision || refs[0].owner !== "owner://STORAGE")
				throw new Error("invalid settings");
			db.prepare("INSERT INTO activated VALUES(?,?)").run("web", revision);
			return true;
		});
		let consumer = "web";
		const manager = openPrivateDatabase(db, plan, "database", {
			profile: "binding.sqlite-private/v1",
			canManage: (id, store, revision) =>
				id === deployment && store === "database" && revision === planHash,
			allowPrivate: (_, __, name) => name === "web" || name === "worker",
			authenticate: () => ({ deployment, consumer }),
		});
		const open = () =>
			openReleaseStation(db, plan, {
				prepare(resource, owner) {
					db.prepare("INSERT INTO local_host VALUES(?,?)").run(
						owner,
						resource.name,
					);
					return true;
				},
				discard(resource, owner) {
					db.prepare("DELETE FROM local_host WHERE owner=? AND name=?").run(
						owner,
						resource.name,
					);
					return true;
				},
				probe(resource, owner) {
					return (
						Boolean(
							db
								.prepare("SELECT 1 FROM local_host WHERE owner=? AND name=?")
								.get(owner, resource.name),
						) &&
						(resource.name !== "web" ||
							Boolean(
								db.prepare("SELECT 1 FROM activated WHERE service='web'").get(),
							))
					);
				},
				transition(next) {
					if (next === null) {
						const grant = manager.current();
						if (!grant) throw new Error("grant absent");
						manager.disconnect(grant.generation);
						job.task.stop();
					} else {
						manager.rotate(null, (service, ref) => {
							consumer = service;
							manager.session(ref).read("job");
							return true;
						});
					}
					return true;
				},
			});
		const controller = () => ({ ...fixture.controller, driver: open().driver });
		const generation = "first";
		const apply = () =>
			reconcileRelease(controller(), source, composeAuthority, {
				generation,
				planHash,
				expectedPublication: null,
			});
		expect(open().route(8080)).toBeNull();
		await expect(apply()).resolves.toBe("published");
		expect(open().route(8080)?.service).toBe("web");
		expect(db.prepare("SELECT service FROM station_routes").all()).toEqual([
			{ service: "web" },
		]);
		const grant = manager.current();
		if (!grant) throw new Error("missing grant");
		const connect = (name: string) => {
			consumer = name;
			const ref = privateDatabaseBindings(
				plan,
				"database",
				grant.generation,
			).find((binding) => binding.resourceRef === name);
			if (!ref) throw new Error("missing binding");
			return manager.session(ref.id);
		};
		const worker = connect("worker");
		job.advance(1);
		const commit = async () => () => {
			worker.write("job", "done");
			return true as const;
		};
		await Promise.all([job.task.tick(commit), job.reopen().tick(commit)]);
		expect(job.task.view().last?.state).toBe("completed");
		expect(connect("web").read("job")).toBe("done");
		await expect(apply()).resolves.toBe("published");
		expect(manager.current()).toEqual(grant);
		const status = await readReleaseProgress(
			controller(),
			source,
			composeAuthority,
			generation,
		);
		expect(status.publicationRecorded).toBe(true);
		const reader = connect("web");
		await reconcileRelease(
			controller(),
			source,
			composeAuthority,
			{ generation, planHash, expectedPublication: status.attempt },
			"stop",
		);
		expect(open().route(8080)).toBeNull();
		expect(job.reopen().view().state).toBe("stopped");
		expect(() => reader.read("job")).toThrow("unavailable");
		expect(db.prepare("SELECT name FROM local_host").all()).toEqual([
			{ name: "store_files" },
		]);
		expect(db.prepare("SELECT payload FROM private_records").all()).toEqual([
			{ payload: "done" },
		]);
	} finally {
		db.close();
	}
});
