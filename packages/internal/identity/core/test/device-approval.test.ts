import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import {
	createDeviceApprovalCoordinator,
	type DeviceApprovalProvider,
	type DeviceApprovalRequest,
} from "../src/device-approval.js";
import {
	authorizeSession,
	type SessionGrant,
	type SessionRequest,
} from "../src/session-authorization.js";

const scope = [{ port: "inference", resource: "demo", verbs: ["connect"] }];
const session: SessionRequest = {
	issuer: "issuer",
	audience: "platform",
	relay: "https://relay.example",
	tenant: "tenant",
	project: "project",
	owner: "owner",
	actor: { kind: "agent", id: "worker" },
	version: 2,
	handle: "sensitive-grant",
	port: "inference",
	resource: "demo",
	verb: "connect",
};
const grant: SessionGrant = {
	...session,
	scope,
	expiresAtMs: 80000,
	revoked: false,
	delegation: { expiresAtMs: 60000, revoked: false, scope },
};

it("checks the grant and its delegation separately at the requested destination", async () => {
	const access = (change: Partial<SessionGrant>, at = 0) =>
		authorizeSession(
			session,
			{ verify: async () => ({ ...grant, ...change }) },
			() => at,
		);
	expect(await access({})).toBe("authorized");
	for (const mismatch of [
		{ issuer: "foreign" },
		{ relay: "https://foreign.example" },
		{ project: "other" },
		{ revoked: true },
		{ version: 1 },
		{ delegation: undefined },
		{ delegation: { ...grant.delegation, scope: [] } },
	]) {
		expect(await access(mismatch)).toBe("denied");
	}
	expect(await access({}, 60000)).toBe("denied");
	const actor = { kind: "service", id: "ci" };
	expect(
		await authorizeSession(
			{ ...session, actor },
			{ verify: async () => ({ ...grant, actor }) },
			() => 0,
		),
	).toBe("denied");
	const service = {
		...session,
		actor,
		port: "ci",
		resource: "repo",
		verb: "review",
	};
	const authority = {
		verify: async () => ({
			...grant,
			actor,
			scope: [{ port: "ci", resource: "repo", verbs: ["review"] }],
		}),
	};
	expect(await authorizeSession(service, authority, () => 0)).toBe(
		"authorized",
	);
	expect(
		await authorizeSession(
			{ ...service, project: "unrelated" },
			authority,
			() => 0,
		),
	).toBe("denied");
	expect(
		await authorizeSession(
			session,
			{
				verify: async () => {
					throw new Error("offline");
				},
			},
			() => 0,
		),
	).toBe("unavailable");
	expect(
		await authorizeSession(session, { verify: async () => null }, () => 0),
	).toBe("denied");
});

function scenario(store: DatabaseSync) {
	let time = 0;
	const notifications: unknown[] = [];
	let count = 0;
	const state = { revoked: false, connected: false };
	const provider: DeviceApprovalProvider = {
		id: "demo",
		verificationOrigin: "https://provider.example",
		async start() {
			count++;
			return {
				verificationUri: "https://provider.example/device",
				userCode: `private-code-${count}`,
				reference: `ref-${count}`,
				retryAfterMs: 1000,
				expiresAtMs: time + 5000,
			};
		},
		async poll(reference) {
			return { reference, status: state.connected ? "approved" : "pending" };
		},
		async connected() {
			return state.connected;
		},
	};
	const restart = (db = store) =>
		createDeviceApprovalCoordinator({
			store: db,
			authority: { verify: async () => ({ ...grant, revoked: state.revoked }) },
			provider,
			now: () => time,
			renewOnExpiry: true,
		});
	const request = (taskId: string) => ({
		session,
		taskId,
		deadlineMs: 30000,
		onChallenge: (value: Parameters<DeviceApprovalRequest["onChallenge"]>[0]) =>
			notifications.push(value),
	});
	return {
		state,
		provider,
		request,
		restart,
		notifications,
		advance: (ms: number) => {
			time += ms;
		},
	};
}

it("shares a private challenge, ignores stale completion and resumes each task once after restart", async () => {
	const directory = mkdtempSync(join(tmpdir(), "hobo-device-"));
	const file = join(directory, "device.db");
	let db = new DatabaseSync(file);
	try {
		const s = scenario(db);
		const first = s.restart();
		const results = await Promise.all(
			["a", "b"].map((id) => first.ensure(s.request(id))),
		);
		expect(results.map((r) => r.status)).toEqual(["pending", "pending"]);
		expect(s.notifications).toEqual([
			{
				verificationUri: "https://provider.example/device",
				userCode: "private-code-1",
				expiresAtMs: 5000,
			},
		]);
		db.close();
		db = new DatabaseSync(file);
		const reboot = s.restart(db);
		s.advance(1000);
		s.state.connected = true;
		const poll = s.provider.poll;
		s.provider.poll = async () => ({
			reference: "wrong",
			status: "approved",
			retryAfterMs: 2000,
		});
		expect(await reboot.ensure(s.request("b"))).toEqual({
			status: "pending",
			retryAfterMs: 2000,
		});
		s.advance(2000);
		s.provider.poll = poll;
		for (const id of ["a", "b"]) {
			expect((await reboot.ensure(s.request(id))).status).toBe("ready");
			expect((await reboot.ensure(s.request(id))).status).toBe("consumed");
		}
		for (const table of ["hobo_device_flow", "hobo_device_task"]) {
			expect(
				JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all()),
			).not.toMatch(/private-code|sensitive-grant/);
		}
	} finally {
		if (db.isOpen) db.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("renews once on expiry, fails closed on denial, revocation and transport failure", async () => {
	const db = new DatabaseSync(":memory:");
	try {
		const s = scenario(db);
		const run = () => s.restart().ensure(s.request("a"));
		await run();
		s.advance(5000);
		expect((await run()).status).toBe("pending");
		expect(s.notifications).toHaveLength(2);
		s.advance(5000);
		expect((await run()).status).toBe("expired");
		expect((await run()).status).toBe("expired");
		const other = () => s.restart().ensure(s.request("b"));
		await other();
		s.provider.poll = async () => {
			throw new Error("private-error");
		};
		s.advance(1000);
		expect(await other()).toEqual({ status: "unavailable" });
		s.provider.poll = async (reference) => ({ reference, status: "denied" });
		expect((await other()).status).toBe("denied");
		expect((await other()).status).toBe("denied");
		s.provider.connected = async () => {
			s.state.revoked = true;
			return true;
		};
		expect((await s.restart().ensure(s.request("c"))).status).toBe("denied");
		s.state.revoked = false;
		expect(
			(
				await s
					.restart()
					.ensure({ ...s.request("d"), signal: AbortSignal.abort() })
			).status,
		).toBe("cancelled");
		s.advance(20000);
		expect((await s.restart().ensure(s.request("e"))).status).toBe("expired");
	} finally {
		db.close();
	}
});

it("discards an undelivered challenge before restarting", async () => {
	const db = new DatabaseSync(":memory:");
	try {
		const s = scenario(db);
		const request = s.request("a");
		const failed = await s.restart().ensure({
			...request,
			onChallenge: async () => {
				throw new Error("private delivery failed");
			},
		});
		expect(failed).toEqual({ status: "unavailable" });
		expect((await s.restart().ensure(request)).status).toBe("pending");
		expect(s.notifications).toEqual([
			{
				verificationUri: "https://provider.example/device",
				userCode: "private-code-2",
				expiresAtMs: 5000,
			},
		]);
	} finally {
		db.close();
	}
});
