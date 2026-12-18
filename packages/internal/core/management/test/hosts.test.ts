import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "@hobo/core/sqlite";
import { expect, it } from "vitest";
import { runHeartbeat } from "../src/operations/host-channel.js";
import {
	assessHost,
	HostController,
	inspectLocalHost,
} from "../src/operations.js";

it("inspects without writing and refuses unmet resource requirements", () => {
	const sample = inspectLocalHost(tmpdir(), false);
	expect(assessHost(undefined, sample).status).toBe("unreachable");
	expect(
		assessHost({ ...sample, memoryMiB: 0 }, { ...sample, memoryMiB: 1 }).status,
	).toBe("blocked");
	expect(assessHost(sample, sample).status).toBe("ready");
});

it("reopens the controller without reviving revoked host leases or touching app data", () => {
	const folder = mkdtempSync(join(tmpdir(), "hobo-enroll-"));
	const dbFile = join(folder, "managed.db");
	let db = openSqlite(dbFile);
	try {
		const app = join(folder, "outside.txt");
		writeFileSync(app, "running");
		const before = readdirSync(folder);
		const sample = inspectLocalHost(folder, false);
		expect(readdirSync(folder)).toEqual(before);
		const scope = { tenant: "alpha", principal: "operator", host: "work" };
		let now = 100;
		let approval = "";
		const make = () =>
			new HostController(
				db,
				(s, d) => s.tenant === scope.tenant && d.digest === approval,
				() => now,
			);
		let host = make();
		const plan = host.review(scope, "enroll", sample, sample);
		expect(() => host.change(scope, plan, sample, sample)).toThrow(/approval/);
		approval = plan.digest;
		const first = host.change(scope, plan, sample, sample);
		if (!first) throw new Error("Registration failed");
		expect(host.change(scope, plan, sample, sample)).toEqual(first);
		expect(host.status(scope)).toMatchObject({
			automation: "unavailable",
			lastSeen: undefined,
		});
		expect(() => host.heartbeat({ ...scope, host: "another" }, first)).toThrow(
			/Stale/,
		);
		now--;
		expect(() => host.heartbeat(scope, first)).toThrow(/Stale/);
		now++;
		expect(() =>
			host.change(scope, plan, sample, { ...sample, cpuSlots: 0 }),
		).toThrow(/changed/);
		expect(() => host.heartbeat({ ...scope, tenant: "other" }, first)).toThrow(
			/Stale/,
		);
		host.heartbeat(scope, first);
		db.close();
		db = openSqlite(dbFile);
		host = make();
		now += 31_000;
		expect(host.status(scope)).toMatchObject({
			automation: "unavailable",
			workloads: "independent",
		});
		const reconnect = host.review(scope, "reconnect", sample, sample);
		approval = reconnect.digest;
		const next = host.change(scope, reconnect, sample, sample);
		if (!next) throw new Error("Reconnect failed");
		expect(host.status(scope)).toMatchObject({
			automation: "unavailable",
			lastSeen: undefined,
		});
		expect(() => host.heartbeat(scope, first)).toThrow(/Stale/);
		host.heartbeat(scope, next);
		expect(host.status(scope).automation).toBe("available");
		const revoke = host.review(scope, "revoke", sample);
		approval = revoke.digest;
		expect(host.change(scope, revoke, sample)).toBeUndefined();
		expect(host.change(scope, revoke, sample)).toBeUndefined();
		expect(() => host.heartbeat(scope, next)).toThrow(/Stale/);
		expect(host.status(scope).state).toBe("revoked");
		approval = plan.digest;
		expect(() => host.change(scope, plan, sample, sample)).toThrow(/changed/);
		expect(readFileSync(app, "utf8")).toBe("running");
	} finally {
		db.close();
		rmSync(folder, { recursive: true, force: true });
	}
});

it("backs off while offline, resets on contact and stops on revocation, cancellation or expiry", async () => {
	const wait: number[] = [];
	const signal = new AbortController();
	const results = [
		"unavailable",
		"unavailable",
		"unavailable",
		"unavailable",
		"unavailable",
		"unavailable",
		"accepted",
		"unavailable",
		"refused",
	] as const;
	let i = 0;
	const expires = Date.now() + 120_000;
	const end = await runHeartbeat(
		expires,
		signal.signal,
		async () => results[i++] ?? "refused",
		async (ms) => {
			wait.push(ms);
		},
	);
	expect(end).toBe("refused");
	expect(wait).toEqual([1000, 2000, 4000, 8000, 15000, 15000, 15000, 1000]);
	expect(i).toBe(results.length);
	const unexpected = async () => {
		throw new Error("Unexpected heartbeat");
	};
	expect(await runHeartbeat(Date.now(), signal.signal, unexpected)).toBe(
		"expired",
	);
	expect(
		await runHeartbeat(
			expires,
			signal.signal,
			async () => {
				signal.abort();
				return "unavailable";
			},
			unexpected,
		),
	).toBe("stopped");
	expect(await runHeartbeat(expires, signal.signal, unexpected)).toBe(
		"stopped",
	);
});

it("never revives an expired lease after clock rollback or a database reopen", () => {
	const directory = mkdtempSync(join(tmpdir(), "host-expiry-"));
	const file = join(directory, "controller.db");
	let db = openSqlite(file);
	try {
		const sample = inspectLocalHost(directory, false);
		let now = 1000;
		const make = () =>
			new HostController(
				db,
				() => true,
				() => now,
			);
		let host = make();
		for (const observed of ["status", "heartbeat", "replay"] as const) {
			const scope = { tenant: "alpha", host: observed, principal: "owner" };
			const plan = host.review(scope, "enroll", sample, sample);
			const lease = host.change(scope, plan, sample, sample);
			if (!lease) throw new Error("Missing enrollment");
			now = lease.expiresMs - 10000;
			host.heartbeat(scope, lease);
			now = lease.expiresMs;
			if (observed === "heartbeat")
				expect(() => host.heartbeat(scope, lease)).toThrow(/Stale/);
			if (observed === "status")
				expect(host.status(scope).automation).toBe("unavailable");
			if (observed === "replay")
				expect(() => host.change(scope, plan, sample, sample)).toThrow(
					/Expired/,
				);
			db.close();
			db = openSqlite(file);
			host = make();
			now -= 5000;
			expect(host.status(scope).automation).toBe("unavailable");
			expect(() => host.heartbeat(scope, lease)).toThrow(/Stale/);
			expect(() => host.change(scope, plan, sample, sample)).toThrow(/Expired/);
			const renewal = host.review(scope, "reconnect", sample, sample);
			const newer = host.change(scope, renewal, sample, sample);
			if (!newer) throw new Error("Missing renewed lease");
			expect(newer.generation).toBe(lease.generation + 1);
			expect(() => host.heartbeat(scope, lease)).toThrow(/Stale/);
			host.heartbeat(scope, newer);
			expect(host.status(scope).automation).toBe("available");
		}
	} finally {
		db.close();
		rmSync(directory, { recursive: true, force: true });
	}
});
