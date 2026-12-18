import { createSecretKey, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { createMemorySecretsPort } from "@hobo/identity-core";
import {
	type AuthContext,
	capabilityForTool,
	cdAgentCapability,
} from "@hobo/mcp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { CdMcpDelegation } from "../src/cd-mcp-delegation.js";
import type { CdReleaseSession } from "../src/cd-operators.js";
import { composeReleaseOperators } from "../src/cd-operators.js";
import { openCdRuntime } from "../src/cd-runtime.js";
import { composeHoboMcp } from "../src/mcp-serve.js";
import { serveMcpStdio } from "../src/mcp-stdio.js";
import { previewKey, proposalPlan } from "./support/cd-parity.js";

const failedRevision = `sha256:${"d".repeat(64)}` as const;
const inspect = [
	"inspect-source",
	"--app",
	"checkout",
	"--subject",
	"registry",
	"--subscription",
	"stable",
	"--json",
];
function call(
	id: number,
	args: unknown[],
	tool = "cd",
	extra: { cwd?: string; principal?: string } = {},
) {
	return JSON.stringify({
		jsonrpc: "2.0",
		id,
		method: "tools/call",
		params: { name: tool, arguments: { args, camp: "prod", ...extra } },
	});
}
function cancel(requestId: number) {
	return JSON.stringify({
		jsonrpc: "2.0",
		method: "notifications/cancelled",
		params: { requestId },
	});
}
const response = z.object({
	id: z.number(),
	result: z.object({
		isError: z.boolean(),
		content: z.array(z.object({ text: z.string() })),
	}),
});
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(
	tenant: string,
	reference: `sha256:${string}`,
	unbound?: CdReleaseSession["principal"],
) {
	const cwd = await mkdtemp(join(tmpdir(), "hobo-cd-mcp-"));
	vi.stubEnv("XDG_STATE_HOME", join(cwd, "state"));
	cleanup.push(() => rm(cwd, { recursive: true, force: true }));
	const result = await openCdRuntime({
		cwd,
		home: cwd,
		env: { HOBO_TENANT: tenant },
		simulate: true,
	});
	if (!result.ok) throw new Error("No local runtime");
	cleanup.push(() => result.value.close());
	const principal = {
		kind: "agent",
		id: "release-agent",
		delegatedBy: { kind: "user", id: "approver" },
	} as const;
	const subject = `invoking-${tenant}`;
	const auth: AuthContext = {
		subject,
		tenant,
		principal,
		scope: [
			...["up", "down", "deploy", "cd", "ci"].map(capabilityForTool),
			cdAgentCapability("checkout", "prod", "inspect-source"),
			cdAgentCapability("checkout", "prod", "propose"),
		].map(({ port, resource, verb }) => ({ port, resource, verbs: [verb] })),
	};
	const time = Date.now();
	const {
		proposals,
		planDigest,
		targetId,
		id: predecessor,
	} = proposalPlan(tenant, time, time + 600000, "checkout");
	const canary = `private-session-canary-${tenant}`;
	const counts = {
		lookup: 0,
		owner: 0,
		writes: 0,
		proposals: 0,
		inspections: 0,
	};
	const controls = {
		valid: true,
		app: "checkout",
		expiresAt: time + 600000,
		sessionId: `lease-${tenant}`,
		wrongPrincipal: false,
	};
	const audit: Array<Parameters<CdMcpDelegation["audit"]>[0]> = [];
	const origin = composeReleaseOperators(result.value, {
		cursorKey: createSecretKey(randomBytes(32)),
		async authenticate(credentials) {
			if (credentials.value !== `Bearer ${canary}` || !controls.valid) return;
			return {
				tenant,
				kind: "bearer",
				audience: "cd-operator",
				apps: ["checkout"],
				principal:
					unbound ??
					(controls.wrongPrincipal ? principal.delegatedBy : principal),
			};
		},
		bind: () => ({
			...(!unbound ? { proposals } : undefined),
			async role() {
				return "proposal-agent";
			},
			async current({ subjectId, app }) {
				return {
					tenant,
					app,
					subjectId,
					version: 3,
					generation: 0,
					expiresAt: time + 600000,
					stepId: "publish",
					planDigest,
					targetId,
					state: "ready",
				};
			},
			async authorize() {
				return { allowed: true, reason: "AUTHORIZED" };
			},
			async providerEvidence() {
				return { status: "unknown" };
			},
			sources: {
				async inspect() {
					counts.inspections++;
					return { ok: true, value: [reference] };
				},
			},
			releases: {
				async adopt() {
					counts.writes++;
					return { ok: true, value: [] };
				},
			},
			decisions: {
				async review(command, ctx) {
					expect(ctx.principal).toEqual(unbound ?? principal);
					expect(ctx.tenant).toBe(tenant);
					expect(command.request.verb).toBe("propose");
					counts.proposals++;
					return { ok: true, value: [reference] };
				},
			},
			controller: {
				async dispatch() {
					counts.writes++;
					return { ok: true, value: [] };
				},
			},
		}),
	});
	if (!origin.actions) throw new Error("Missing action mount");
	const draft = {
		v: 1,
		verb: "propose",
		app: "checkout",
		subjectId: predecessor,
		params: { targetId },
		expectedVersion: 3,
		reason: "Review release 2.3",
		idempotencyKey: "preview",
	} as const;
	const key = unbound
		? "reviewed"
		: await previewKey(origin.actions, canary, draft);
	const propose = [
		"propose",
		"--app",
		"checkout",
		"--subject",
		predecessor,
		"--target-id",
		targetId,
		"--expected-version",
		"3",
		"--idempotency-key",
		key,
		"--reason",
		"Review release 2.3",
		"--reviewed",
		"--json",
	];
	const delegatedCd: CdMcpDelegation = {
		actions: origin.actions,
		async resolve(ctx) {
			return controls.valid
				? {
						tenant,
						principal,
						subject,
						app: controls.app,
						camp: "prod",
						sessionId: controls.sessionId,
						action: ctx.action,
						subjectId: ctx.subjectId,
						expiresAt: controls.expiresAt,
					}
				: undefined;
		},
		async authenticate() {
			counts.lookup++;
			return `Bearer ${canary}`;
		},
		async review() {
			return {
				tenant,
				app: "checkout",
				camp: "prod",
				source: "registry",
				subscription: "stable",
				expectedVersion: 3,
				planDigest,
				targetId,
				failedRevision,
				predecessor,
				metric: "error-rate",
				observed: 58,
				threshold: 5,
				observedAt: time,
				expiresAt: time + 600000,
				compatible: true,
				evidenceRefs: [reference],
			};
		},
		audit(decision) {
			audit.push(decision);
		},
	};
	async function batch(lines: string[], caller = auth) {
		const output = new PassThrough();
		let log = "";
		output.on("data", (chunk) => {
			log += chunk.toString();
		});
		const privateStore = createMemorySecretsPort();
		const composed = composeHoboMcp({
			output,
			projectDir: cwd,
			remote: false,
			delegatedCd,
			async ownerSignIn() {
				return {
					kind: "owner",
					owner: {
						id: "infisical",
						chosen: true,
						missing: [],
						handOffSignIn: undefined,
						opened: {
							id: "infisical",
							port: {
								...privateStore,
								async access(name) {
									counts.owner++;
									return privateStore.access(name);
								},
							},
							reference: (name) => `owner://${name}`,
						},
						infisicalFolder: undefined,
						unopened: undefined,
						stage: async () => {
							throw new Error(canary);
						},
					},
				};
			},
		});
		try {
			expect(await composed.sessions.establish(cwd, "cd")).toMatchObject({
				status: "established",
			});
			expect(composed.sessions.status(cwd, "cd").established).toBe(true);
			await serveMcpStdio({
				server: composed.server,
				session: composed.session,
				auth: caller,
				input: Readable.from([`${lines.join("\n")}\n`]),
				output,
			});
			expect(log + JSON.stringify(audit)).not.toContain(canary);
			return log
				.trim()
				.split("\n")
				.map((line) => response.parse(JSON.parse(line)));
		} finally {
			await composed.close();
			output.destroy();
		}
	}
	return {
		async direct() {
			const { actions } = origin;
			if (!actions) throw Error("Missing mount");
			const signal = new AbortController().signal;
			const session = await actions.authenticate(
				{ kind: "bearer", value: `Bearer ${canary}` },
				signal,
			);
			if (!session) throw Error("Missing session");
			const response = await actions.endpoint.invoke(
				"propose",
				new TextEncoder().encode(
					JSON.stringify({ ...draft, idempotencyKey: key }),
				),
				{ tenant, principal: session.principal, signal, now: Date.now },
			);
			if (!(response.body instanceof Uint8Array))
				throw Error("Unexpected response");
			return z
				.object({ reason: z.string() })
				.parse(JSON.parse(new TextDecoder().decode(response.body))).reason;
		},
		batch,
		propose,
		audit,
		counts,
		auth,
		controls,
		principal,
		subject,
		reference,
	};
}

it("requires inventory for every agent in the operator chain while preserving direct human review", async () => {
	const user = { kind: "user", id: "owner" } as const;
	const agent = { kind: "agent", id: "helper", delegatedBy: user } as const;
	for (const principal of [
		agent,
		{ kind: "service", id: "worker", delegatedBy: agent } as const,
	]) {
		const f = await fixture("alpha", failedRevision, principal);
		expect(await f.direct()).toBe("DENIED");
		expect(f.counts.proposals).toBe(0);
	}
	const direct = await fixture("alpha", failedRevision, user);
	expect(await direct.direct()).toBe("ACCEPTED");
	expect(direct.counts.proposals).toBe(1);
});

describe("CD delegation over stdio", () => {
	it("previews without requesting review, then accepts only the exact delegated key", async () => {
		const f = await fixture("alpha", `sha256:${"e".repeat(64)}`);
		const key = f.propose[f.propose.indexOf("--idempotency-key") + 1];
		if (!key) throw Error("No bound key");
		const draft = f.propose.filter(
			(arg) =>
				arg !== "--idempotency-key" && arg !== key && arg !== "--reviewed",
		);
		const [preview] = await f.batch([call(1, [...draft, "--preview"])]);
		expect(preview?.result.isError).toBe(false);
		expect(JSON.stringify(preview?.result)).toContain(key);
		expect(f.counts.proposals).toBe(0);
		const [denied] = await f.batch([
			call(
				2,
				f.propose.map((arg) => (arg === key ? "wrong-key" : arg)),
			),
		]);
		expect(denied?.result.isError).toBe(true);
		expect(f.counts.proposals).toBe(0);
		const [accepted] = await f.batch([call(3, f.propose)]);
		expect(accepted?.result.isError).toBe(false);
		expect(f.counts).toMatchObject({ proposals: 1, writes: 0, owner: 0 });
	});
	it("keeps the signed-in owner out of inspection and review, even with a permissive tool grant", async () => {
		const f = await fixture("alpha", `sha256:${"e".repeat(64)}`);
		const { propose } = f;
		const rows = await f.batch([call(1, inspect), call(2, propose)]);
		expect(rows.map((r) => r.result.isError)).toEqual([false, false]);
		expect(JSON.stringify(rows)).toContain(failedRevision);
		expect(f.audit.map((a) => a.reason).sort()).toEqual([
			"ACCEPTED",
			"INSPECTED",
		]);
		for (const event of f.audit)
			expect(event).toMatchObject({
				principal: f.principal,
				sessionId: f.controls.sessionId,
				subject: f.subject,
				app: "checkout",
				camp: "prod",
				tenant: "alpha",
			});
		const bad = [
			"adopt",
			"approve",
			"reject",
			"execute",
			"pause",
			"resume",
			"retry",
			"recover",
			"resolve-uncertain",
			"up",
			"down",
			"deploy",
			"promote",
			"rollback",
		].map((verb, id) => call(id, [verb, ...propose.slice(1)]));
		bad.push(
			call(20, ["up", "--hand-off"]),
			call(21, ["deploy"], "up"),
			call(22, ["deploy"], "deploy"),
			call(23, [...propose, ["--execute"]]),
			call(24, propose, "cd", { principal: "owner" }),
			call(25, inspect, "cd", { cwd: "/" }),
		);
		expect((await f.batch(bad)).every((r) => r.result.isError)).toBe(true);
		expect(f.counts).toEqual({
			lookup: 2,
			owner: 0,
			writes: 0,
			proposals: 1,
			inspections: 1,
		});
	});
	it("refuses missing, expired and crossed grants before consulting the delegated credential", async () => {
		const f = await fixture("alpha", `sha256:${"e".repeat(64)}`);
		const reject = async (caller = f.auth) =>
			expect(
				(await f.batch([call(1, inspect)], caller))[0]?.result.isError,
			).toBe(true);
		await reject({
			...f.auth,
			principal: { kind: "agent", id: f.principal.id },
		});
		await reject({ ...f.auth, subject: "other" });
		f.controls.valid = false;
		await reject();
		f.controls.valid = true;
		f.controls.app = "other";
		await reject();
		f.controls.app = "checkout";
		f.controls.expiresAt = 1;
		await reject();
		expect(f.counts.lookup).toBe(0);
		f.controls.expiresAt = Date.now() + 300000;
		f.controls.wrongPrincipal = true;
		await reject();
		expect(f.counts).toEqual({
			lookup: 1,
			owner: 0,
			writes: 0,
			proposals: 0,
			inspections: 0,
		});
	});
	it("isolates 100 interleaved calls with 50 cancellations and two reconnections", async () => {
		const a = await fixture("north", `sha256:${"e".repeat(64)}`);
		const b = await fixture("south", `sha256:${"f".repeat(64)}`);
		for (let phase = 0; phase < 2; phase++) {
			const lines = (propose: string[]) =>
				Array.from({ length: 25 }, (_, index) => {
					const id = index + phase * 25;
					return [
						call(id, id % 4 === 1 ? propose : inspect),
						...(id % 2 === 0 ? [cancel(id)] : []),
					];
				}).flat();
			await Promise.all(
				[
					[a, b],
					[b, a],
				].map(async (pair) => {
					const [local, other] = pair;
					if (!local || !other) throw new Error("missing session");
					const rows = await local.batch(lines(local.propose));
					expect(rows).toHaveLength(25);
					for (const { id, result } of rows) {
						expect(result.isError).toBe(id % 2 === 0);
						const text = JSON.stringify(result.content);
						if (id % 2 === 1) expect(text).toContain(local.reference);
						else expect(text).toContain("MCP_CANCELLED");
						expect(text).not.toContain(other.reference);
					}
				}),
			);
		}
		for (const f of [a, b]) {
			expect(f.counts).toMatchObject({
				proposals: 1,
				writes: 0,
				owner: 0,
				lookup: 25,
			});
			expect(f.audit).toHaveLength(25);
		}
	});
});
