import { openSqlite } from "@hobo/core/sqlite";
import { describe, expect, it } from "vitest";
import { planCompose } from "../src/release/compose.js";
import { openPrivateDatabase } from "../src/release/private-database.js";
import { openReleaseStation } from "../src/release/station.js";
import {
	composeAuthority,
	composeSource,
	releaseImage,
} from "./support/compose-app.js";

describe("private database custody", () => {
	it("enforces a consumer-bound grant for each operation, including after rotation and disconnect", () => {
		const db = openSqlite(":memory:");
		try {
			const plan = planCompose(
				JSON.stringify(composeSource()),
				composeAuthority,
			);
			let consumer = "web",
				deployment = plan.deploymentId;
			const auth = {
				profile: "binding.sqlite-private/v1",
				canManage: () => true,
				allowPrivate: () => true,
				authenticate: () => ({ consumer, deployment }),
			};
			const access = openPrivateDatabase(db, plan, "database", auth);
			const first = access.rotate(null, () => true);
			const web = access.session(first.bindings[0].id);
			web.write("p", "data");
			consumer = "worker";
			expect(() => web.read("p")).toThrow("unavailable");
			const worker = access.session(first.bindings[1].id);
			expect(worker.read("p")).toBe("data");
			deployment = "other";
			expect(() => worker.read("p")).toThrow("unavailable");
			deployment = plan.deploymentId;
			expect(() =>
				access.rotate(first.generation, (target) => target !== "worker"),
			).toThrow("unavailable");
			expect(worker.read("p")).toBe("data");
			const next = access.rotate(first.generation, () => true);
			expect(() => worker.write("p", "stale")).toThrow("unavailable");
			consumer = "web";
			expect(() => web.read("p")).toThrow("unavailable");
			const replacement = access.session(next.bindings[0].id);
			access.disconnect(next.generation);
			expect(() => replacement.read("p")).toThrow("unavailable");
			const rebound = access.rotate(null, () => true);
			expect(access.session(rebound.bindings[0].id).read("p")).toBe("data");
			expect(JSON.stringify(rebound)).not.toContain("sqlite://");
		} finally {
			db.close();
		}
	});
	it("checks compatibility before creating any records", () => {
		const plan = planCompose(JSON.stringify(composeSource()), composeAuthority);
		const db = openSqlite(":memory:");
		try {
			const denied = {
				canManage: () => true,
				profile: "binding.http/v1",
				allowPrivate: () => true,
				authenticate: () => ({
					consumer: "web",
					deployment: plan.deploymentId,
				}),
			};
			expect(() => openPrivateDatabase(db, plan, "database", denied)).toThrow(
				"unavailable",
			);
			expect(() =>
				openPrivateDatabase(db, plan, "database", {
					...denied,
					profile: "binding.sqlite-private/v1",
					allowPrivate: () => false,
				}),
			).toThrow("unavailable");
			expect(db.prepare("SELECT * FROM sqlite_master").all()).toEqual([]);
		} finally {
			db.close();
		}
	});
});

it("rolls back both publication and grants after a failed station transition", async () => {
	const db = openSqlite(":memory:");
	try {
		const source = composeSource();
		const current = planCompose(JSON.stringify(source), composeAuthority);
		source.services.web.image = releaseImage("web", "f");
		const candidate = planCompose(JSON.stringify(source), composeAuthority);
		const deployment = current.deploymentId;
		const first = `release:${deployment}:first`;
		const next = `release:${deployment}:next`;
		let consumer = "web";
		const authority = {
			profile: "binding.sqlite-private/v1",
			allowPrivate: () => true,
			canManage: () => true,
			authenticate: () => ({ deployment, consumer }),
		};
		const old = openPrivateDatabase(db, current, "database", authority);
		const access = old.rotate(null, () => true);
		const reader = old.session(access.bindings[0].id);
		reader.write("state", "kept");
		const host = {
			prepare: () => true as const,
			discard: () => true as const,
			probe: () => true,
		};
		const live = openReleaseStation(db, current, host);
		for (const resource of current.plan.resources)
			await live.driver.ensurePrivate(resource, first, 1n);
		await live.driver.publish(current, first, null, 1n);
		const manager = openPrivateDatabase(db, candidate, "database", {
			...authority,
			canTransfer: (id, name, from, to, generation) =>
				id === deployment &&
				name === "database" &&
				from === current.planHash &&
				to === candidate.planHash &&
				generation === access.generation,
		});
		expect(() => manager.rotate(access.generation, () => true)).toThrow(
			"unavailable",
		);
		expect(() =>
			manager.transfer(candidate.planHash, access.generation, () => true),
		).toThrow("unavailable");
		let fail = true;
		const updated = openReleaseStation(db, candidate, {
			...host,
			transition() {
				manager.transfer(
					current.planHash,
					access.generation,
					(service, ref) => {
						consumer = service;
						return manager.session(ref).read("state") === "kept";
					},
				);
				consumer = "web";
				if (fail) throw new Error("disconnect");
				return true;
			},
		});
		for (const resource of candidate.plan.resources)
			await updated.driver.ensurePrivate(resource, next, 2n);
		await expect(
			updated.driver.publish(candidate, next, first, 2n),
		).rejects.toThrow("transaction");
		expect(live.route(8080)?.attempt).toBe(first);
		expect(reader.read("state")).toBe("kept");
		fail = false;
		await updated.driver.publish(candidate, next, first, 3n);
		expect(live.route(8080)?.attempt).toBe(next);
		expect(() => reader.read("state")).toThrow("unavailable");
		const generation = manager.current()?.generation;
		if (!generation) throw new Error("expected active grant");
		expect(() => old.current()).toThrow("unavailable");
		expect(() => old.disconnect(generation)).toThrow("unavailable");
		expect(() => old.rotate(generation, () => true)).toThrow("unavailable");
		expect(() =>
			old.transfer(candidate.planHash, generation, () => true),
		).toThrow("unavailable");
		expect(manager.current()?.generation).toBe(generation);
	} finally {
		db.close();
	}
});
