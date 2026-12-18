import { createHash, randomUUID } from "node:crypto";
import type { SqliteConnection } from "@hobo/core/sqlite";
import { isJsonNumber, isJsonString } from "./json.js";
import {
	authorizeSession,
	type SessionAuthority,
	type SessionRequest,
} from "./session-authorization.js";

export type DeviceChallenge = Readonly<{
	reference: string;
	verificationUri: string;
	userCode: string;
	expiresAtMs: number;
	retryAfterMs: number;
}>;

export type DeviceOutcome =
	| Readonly<{ status: "pending"; retryAfterMs: number }>
	| Readonly<{
			status:
				| "ready"
				| "consumed"
				| "denied"
				| "expired"
				| "cancelled"
				| "unavailable";
	  }>;

export interface DeviceApprovalProvider {
	readonly id: string;
	readonly verificationOrigin: string;
	start(binding: string, signal: AbortSignal): Promise<DeviceChallenge>;
	poll(
		reference: string,
		signal: AbortSignal,
	): Promise<
		Readonly<{
			reference: string;
			status: "approved" | "pending" | "denied" | "expired" | "cancelled";
			retryAfterMs?: number;
		}>
	>;
	connected(binding: string, signal: AbortSignal): Promise<boolean>;
}

export type DeviceApprovalRequest = Readonly<{
	session: SessionRequest;
	taskId: string;
	deadlineMs: number;
	signal?: AbortSignal;
	onChallenge: (
		input: Pick<
			DeviceChallenge,
			"verificationUri" | "userCode" | "expiresAtMs"
		>,
	) => void;
}>;

export function createDeviceApprovalCoordinator(input: {
	authority: SessionAuthority;
	store: SqliteConnection;
	provider: DeviceApprovalProvider;
	now?: () => number;
	renewOnExpiry?: boolean;
}) {
	const { authority, store, provider, now = Date.now } = input;
	store.exec(`
 CREATE TABLE IF NOT EXISTS hobo_device_flow(
 binding TEXT PRIMARY KEY, reference TEXT, expires INTEGER, next INTEGER NOT NULL DEFAULT 0,
 renewed INTEGER NOT NULL DEFAULT 0, ticket TEXT, lease INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS hobo_device_task(
 id TEXT PRIMARY KEY, binding TEXT NOT NULL, deadline INTEGER NOT NULL,
 state TEXT NOT NULL DEFAULT 'waiting');
 CREATE INDEX IF NOT EXISTS hobo_device_waiters ON hobo_device_task(binding,state);
 CREATE INDEX IF NOT EXISTS hobo_device_deadline ON hobo_device_task(deadline);
 `);
	const run = (sql: string) => store.prepare(sql);
	const hash = (values: readonly (string | number)[]) =>
		createHash("sha256").update(JSON.stringify(values)).digest("hex");
	async function attempt(
		request: DeviceApprovalRequest,
	): Promise<DeviceOutcome> {
		const { session: s, taskId, deadlineMs } = request;
		if (
			!taskId ||
			s.port !== "inference" ||
			s.resource !== provider.id ||
			s.verb !== "connect" ||
			!Number.isSafeInteger(deadlineMs)
		)
			return { status: "denied" };
		const binding = hash([
			s.issuer,
			s.audience,
			s.relay,
			s.tenant,
			s.project,
			s.owner,
			s.actor.kind,
			s.actor.id,
			s.version,
			provider.id,
			s.handle,
		]);
		const id = hash([s.tenant, s.project, taskId]);
		const ticket = randomUUID();
		const authorized = () => authorizeSession(s, authority, now);
		let held = false;
		try {
			const access = await authorized();
			if (access !== "authorized") return { status: access };
			const time = now();
			if (time >= deadlineMs) return { status: "expired" };
			run("DELETE FROM hobo_device_task WHERE deadline<=?").run(time);
			run(
				"DELETE FROM hobo_device_flow WHERE lease<=? AND NOT EXISTS(SELECT 1 FROM hobo_device_task WHERE binding=hobo_device_flow.binding)",
			).run(time);
			run(
				"INSERT OR IGNORE INTO hobo_device_task(id,binding,deadline) VALUES(?,?,?)",
			).run(id, binding, deadlineMs);
			const task = run(
				"SELECT state FROM hobo_device_task WHERE id=? AND binding=? AND deadline=?",
			).get(id, binding, deadlineMs);
			if (!task) return { status: "denied" };
			if (
				task.state === "consumed" ||
				task.state === "denied" ||
				task.state === "cancelled" ||
				task.state === "expired"
			)
				return { status: task.state };
			if (task.state !== "waiting") return { status: "denied" };
			const cancelled = (): DeviceOutcome => {
				run(
					"UPDATE hobo_device_task SET state='cancelled' WHERE id=? AND state='waiting'",
				).run(id);
				return { status: "cancelled" };
			};
			if (request.signal?.aborted) return cancelled();
			run("INSERT OR IGNORE INTO hobo_device_flow(binding) VALUES(?)").run(
				binding,
			);
			const flow = run(
				"UPDATE hobo_device_flow SET ticket=?,lease=? WHERE binding=? AND lease<=? RETURNING *",
			).get(ticket, time + 30000, binding, time);
			if (!flow) return { status: "pending", retryAfterMs: 1000 };
			held = true;
			const signal = AbortSignal.any([
				request.signal ?? new AbortController().signal,
				AbortSignal.timeout(Math.min(29000, deadlineMs - time)),
			]);
			const check = async (): Promise<DeviceOutcome | undefined> => {
				const access = await authorized();
				if (access !== "authorized") return { status: access };
				if (request.signal?.aborted) return cancelled();
				if (now() >= deadlineMs) return { status: "expired" };
				if (
					signal.aborted ||
					!run(
						"SELECT 1 FROM hobo_device_flow WHERE binding=? AND ticket=? AND lease>?",
					).get(binding, ticket, now())
				)
					return { status: "unavailable" };
			};
			const ready = async (): Promise<DeviceOutcome> => {
				const refusal = await check();
				if (refusal) return refusal;
				const result = run(
					"UPDATE hobo_device_task SET state='consumed' WHERE id=? AND binding=? AND state='waiting' AND EXISTS(SELECT 1 FROM hobo_device_flow WHERE binding=? AND ticket=? AND lease>?)",
				).run(id, binding, binding, ticket, now());
				return { status: result.changes === 1 ? "ready" : "unavailable" };
			};
			const finish = (
				status: "denied" | "expired" | "cancelled",
			): DeviceOutcome => {
				run(
					"UPDATE hobo_device_task SET state=? WHERE binding=? AND state='waiting' AND EXISTS(SELECT 1 FROM hobo_device_flow WHERE binding=? AND ticket=?)",
				).run(status, binding, binding, ticket);
				run("DELETE FROM hobo_device_flow WHERE binding=? AND ticket=?").run(
					binding,
					ticket,
				);
				return { status };
			};
			const wait = (ms: number) =>
				Number.isSafeInteger(ms) && ms > 0 ? Math.max(ms, 1000) : 5000;
			const start = async (renew: boolean): Promise<DeviceOutcome> => {
				const refusal = await check();
				if (refusal) return refusal;
				const challenge = await provider.start(binding, signal);
				const stopped = await check();
				if (stopped) return stopped;
				const { reference, verificationUri, userCode, expiresAtMs } = challenge;
				const url = URL.parse(verificationUri);
				if (
					url?.protocol !== "https:" ||
					url.origin !== provider.verificationOrigin ||
					url.username ||
					url.password ||
					!reference ||
					!userCode ||
					!Number.isSafeInteger(expiresAtMs) ||
					expiresAtMs <= now()
				)
					return finish("denied");
				const retryAfterMs = wait(challenge.retryAfterMs);
				const saved = run(
					"UPDATE hobo_device_flow SET reference=?,expires=?,next=?,renewed=? WHERE binding=? AND ticket=? AND lease>?",
				).run(
					reference,
					expiresAtMs,
					now() + retryAfterMs,
					renew ? 1 : 0,
					binding,
					ticket,
					now(),
				);
				if (saved.changes !== 1) return { status: "unavailable" };
				try {
					await request.onChallenge({ verificationUri, userCode, expiresAtMs });
				} catch {
					run(
						"UPDATE hobo_device_flow SET reference=NULL, expires=NULL, next=0 WHERE binding=? AND ticket=? AND reference=?",
					).run(binding, ticket, reference);
					return { status: "unavailable" };
				}
				return { status: "pending", retryAfterMs };
			};
			if (!isJsonString(flow.reference)) {
				if (await provider.connected(binding, signal)) return await ready();
				return await start(false);
			}
			if (!isJsonNumber(flow.next) || !isJsonNumber(flow.expires))
				return { status: "denied" };
			if (flow.next > now() && flow.expires > now())
				return {
					status: "pending",
					retryAfterMs: Math.min(flow.next, flow.expires) - now(),
				};
			const result =
				flow.expires <= now()
					? { reference: flow.reference, status: "expired" as const }
					: await provider.poll(flow.reference, signal);
			const refusal = await check();
			if (refusal) return refusal;
			if (result.reference !== flow.reference || result.status === "pending") {
				const retryAfterMs = wait(result.retryAfterMs ?? 5000);
				run(
					"UPDATE hobo_device_flow SET next=? WHERE binding=? AND ticket=?",
				).run(now() + retryAfterMs, binding, ticket);
				return { status: "pending", retryAfterMs };
			}
			if (result.status === "denied" || result.status === "cancelled")
				return finish(result.status);
			if (result.status === "expired")
				return input.renewOnExpiry && flow.renewed === 0
					? await start(true)
					: finish("expired");
			if (
				result.status !== "approved" ||
				!(await provider.connected(binding, signal))
			)
				return { status: "unavailable" };
			run(
				"UPDATE hobo_device_flow SET reference=NULL, next=0 WHERE binding=? AND ticket=?",
			).run(binding, ticket);
			return await ready();
		} catch {
			if (request.signal?.aborted) {
				run(
					"UPDATE hobo_device_task SET state='cancelled' WHERE id=? AND binding=? AND state='waiting'",
				).run(id, binding);
				return { status: "cancelled" };
			}
			return { status: "unavailable" };
		} finally {
			if (held)
				run(
					"UPDATE hobo_device_flow SET ticket=NULL,lease=0 WHERE binding=? AND ticket=?",
				).run(binding, ticket);
		}
	}
	return {
		ensure: (request: DeviceApprovalRequest): Promise<DeviceOutcome> =>
			attempt(request).catch(() => ({ status: "unavailable" as const })),
	};
}
