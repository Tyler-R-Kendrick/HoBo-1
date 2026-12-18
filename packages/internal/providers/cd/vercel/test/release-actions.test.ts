import { createSecretKey } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Digest } from "@hobo/cd-core";
import type {
	ReleaseActionIntent,
	ReleaseActionRole,
	ReleaseActionVerb,
} from "@hobo/cd-core/service";
import { composeCdHost, openCdRuntime } from "@hobo/cli/cd-platform";
import { expect, it } from "vitest";
import { z } from "zod";
import {
	createCdHttpEntry,
	type DashboardReview,
	REVIEW_PATH,
} from "../src/index.js";

const id = (n: number): Digest => `sha256:${String(n).repeat(64)}`;
const csrf = "valid-csrf-test-token";
const app = "shop";
const targetId = id(1);
const subjectId = id(2);
const planDigest = id(3);
const evidenceDigest = id(4);
const selection = {
	version: "v2.4.1",
	members: [{ key: "web", revision: id(8) }],
	targets: [
		{
			targetId,
			member: "web",
			destination: "prod",
			unit: "requests" as const,
			percent: 10,
			recovery: "restore",
		},
	],
	evidenceRefs: [evidenceDigest],
	costMinor: 4200,
	currency: "USD",
};
function account(verb: ReleaseActionVerb): ReleaseActionRole {
	switch (verb) {
		case "inspect-source":
		case "adopt":
		case "propose":
			return "proposal-agent";
		case "approve":
		case "reject":
			return "approver";
		case "resolve-uncertain":
		case "recover":
			return "incident-operator";
		default:
			return "executor";
	}
}
const wire = z.object({
	csrf: z.string(),
	choices: z.array(
		z.object({
			request: z.looseObject({
				verb: z.string(),
				app: z.string(),
				idempotencyKey: z.string().optional(),
			}),
			selection: z.object({
				members: z.array(z.object({ revision: z.string() })),
				currency: z.string(),
				targets: z.array(z.object({ recovery: z.string() })),
			}),
		}),
	),
});
const response = z.object({
	reason: z.string(),
	operationId: z.string().optional(),
});
it("keeps confirmation attached to the operator, reviewed revision and durable key across rejection, replay and recovery", async () => {
	const home = await mkdtemp(join(tmpdir(), "hobo-operator-review-"));
	const server = createServer();
	const opened = await openCdRuntime({
		env: {},
		home,
		cwd: home,
		simulate: true,
	});
	if (!opened.ok) throw new Error("Runtime unavailable");
	const runtime = opened.value;
	try {
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const { port } = z.object({ port: z.number() }).parse(server.address());
		const origin = `http://127.0.0.1:${port}`;
		let version = 1;
		let active = true;
		let enabled = false;
		const effects: ReleaseActionVerb[] = [];
		async function perform({ request }: ReleaseActionIntent) {
			effects.push(request.verb);
			await new Promise((resolve) => setTimeout(resolve, 5));
			return { ok: true as const, value: [evidenceDigest] };
		}
		const releaseControls = {
			reprice: async () => ({
				planDigest,
				costMinor: 4200,
				ceilingMinor: 4200,
				currency: "USD",
				reviewedCurrency: "USD",
			}),
			cutover: {
				async administer() {
					throw new Error("No release administration in this session");
				},
				async admitted({ subject }: ReleaseActionIntent) {
					return (
						active &&
						subject.planDigest === planDigest &&
						subject.targetId === targetId &&
						subject.tenant === runtime.config.tenant
					);
				},
			},
		};
		const host = await composeCdHost({
			runtime,
			holderId: "review",
			operators: {
				...releaseControls,
				origin,
				cursorKey: createSecretKey(Buffer.alloc(32, 8)),
				authenticate: async (credentials) => {
					if (
						!active ||
						!["actor=proposer", "actor=reviewer"].includes(credentials.value)
					)
						return;
					return {
						kind: "cookie",
						tenant: runtime.config.tenant,
						principal: { kind: "user", id: credentials.value.slice(6) },
						audience: "cd-operator",
						apps: [app],
						verifyCsrf: async (value) => value === csrf,
					};
				},
				bind: () => ({
					role: async (_, scope) => account(scope.verb),
					authorize: async () => ({ allowed: true, reason: "AUTHORIZED" }),
					current: async (request) => ({
						tenant: runtime.config.tenant,
						app,
						subjectId: request.subjectId,
						version,
						generation: version,
						targetId,
						stepId: "publish",
						planDigest,
						expiresAt: Number.MAX_SAFE_INTEGER,
						proposer: { kind: "user", id: "proposer" },
						state:
							request.verb === "retry"
								? "retryable"
								: request.verb === "resume"
									? "paused"
									: request.verb === "resolve-uncertain"
										? "uncertain"
										: "ready",
						retrySafe: true,
					}),
					providerEvidence: async () => ({
						status: "accepted",
						evidenceDigest,
					}),
					sources: {
						inspect: async () => ({ ok: true, value: [evidenceDigest] }),
					},
					releases: { adopt: perform },
					decisions: { review: perform },
					controller: { dispatch: perform },
				}),
			},
		});
		const review: DashboardReview = async (session) => {
			const base = { v: 1 as const, app, subjectId, expectedVersion: version };
			const actions: ReleaseActionVerb[] = [
				"approve",
				"reject",
				"execute",
				"pause",
				"resume",
				"retry",
				"recover",
			];
			return {
				csrf,
				pending: [],
				choices: [
					{
						selection,
						command: {
							v: 1,
							app,
							verb: "inspect-source",
							subjectId: "source",
							params: { subscription: "store" },
						},
					},
					{
						selection,
						command: {
							...base,
							verb: "adopt",
							subjectId: "candidate",
							params: { candidateId: id(9) },
						},
					},
					{
						selection,
						command: { ...base, verb: "propose", params: { targetId } },
					},
					...actions.flatMap((verb) => {
						if (
							verb === "inspect-source" ||
							verb === "adopt" ||
							verb === "propose" ||
							verb === "resolve-uncertain"
						)
							return [];
						if (
							["approve", "reject"].includes(verb) &&
							session.principal.id === "proposer"
						)
							return [];
						return [
							{ selection, command: { ...base, verb, params: { planDigest } } },
						];
					}),
					{
						selection,
						command: {
							...base,
							verb: "resolve-uncertain",
							params: { planDigest, evidenceDigest, outcome: "accepted" },
						},
					},
					{
						selection,
						command: {
							...base,
							app: "foreign",
							verb: "execute",
							params: { planDigest },
						},
					},
				],
			};
		};
		const mount = createCdHttpEntry(async () => host, {
			operatorReview: review,
			operatorReads: "allow",
		});
		const closed = createCdHttpEntry(async () => host, {
			operatorReview: review,
		});
		server.on(
			"request",
			(req, res) => void (enabled ? mount : closed)(req, res),
		);
		const url = origin + REVIEW_PATH;
		const cookie = "actor=proposer";
		const headers = {
			cookie,
			"sec-fetch-site": "same-origin",
			"x-requested-with": "HoBo-CD",
		};
		const read = async (actor = cookie) =>
			wire.parse(
				await (
					await fetch(`${url}/choices`, {
						headers: { ...headers, cookie: actor },
					})
				).json(),
			);
		expect((await fetch(url, { headers })).status).toBe(404);
		enabled = true;
		expect((await fetch(url)).status).toBe(403);
		expect(
			(await fetch(`${url}/choices`, { headers: { cookie } })).status,
		).toBe(403);
		expect((await fetch(`${url}?actor=reviewer`, { headers })).status).toBe(
			403,
		);
		const html = await fetch(url, { headers });
		expect(html.headers.get("content-security-policy")).toContain(
			"form-action 'none'",
		);
		const shell = await html.text();
		expect(shell).not.toContain(csrf);
		expect(shell).not.toContain(planDigest);
		const first = await read();
		expect(first.choices.some((c) => c.request.verb === "approve")).toBe(false);
		expect(JSON.stringify(first)).not.toContain("foreign");
		expect(first.choices[0]?.selection).toMatchObject({
			members: [{ revision: id(8) }],
			currency: "USD",
			targets: [{ recovery: "restore" }],
		});
		const reviewer = "actor=reviewer";
		const second = await read(reviewer);
		expect(second.choices).toHaveLength(11);
		expect(second.csrf).toBe(csrf);
		const request = (data: typeof first, verb: string) => {
			const choice = data.choices.find((c) => c.request.verb === verb);
			if (!choice) throw new Error("Unavailable choice");
			return choice.request;
		};
		const send = (
			input: ReturnType<typeof request>,
			actor = cookie,
			token = csrf,
		) =>
			fetch(`${origin}/v1/cd/actions/${input.verb}`, {
				method: "POST",
				headers: {
					cookie: actor,
					"content-type": "application/json",
					"x-csrf-token": token,
					origin,
				},
				body: JSON.stringify(
					input.verb === "inspect-source"
						? input
						: { ...input, reason: "Reviewed release" },
				),
			});
		const execute = request(first, "execute");
		expect(request(second, "execute").idempotencyKey).not.toEqual(
			execute.idempotencyKey,
		);
		expect(request(await read(), "execute")).toEqual(execute);
		expect(
			(await fetch(`${origin}/v1/cd/actions/execute`, { headers })).status,
		).toBe(405);
		expect((await send(execute, cookie, "wrong")).status).toBe(403);
		expect(
			response.parse(await (await send(request(second, "approve"))).json())
				.reason,
		).toBe("SELF_APPROVAL");
		expect(effects).toEqual([]);
		expect((await send(request(first, "inspect-source"))).status).toBe(200);
		for (const verb of [
			"adopt",
			"propose",
			"approve",
			"execute",
			"pause",
			"resume",
			"retry",
			"recover",
			"resolve-uncertain",
		]) {
			const actor = verb === "approve" ? reviewer : cookie;
			const command = request(await read(actor), verb);
			const pair = await Promise.all([
				send(command, actor),
				send(command, actor),
			]);
			expect(pair.map((r) => r.status)).toEqual([202, 202]);
			const accepted = response.parse(await pair[0].json());
			expect(accepted.operationId).toMatch(/^sha256:/u);
			expect(response.parse(await pair[1].json())).toEqual(accepted);
			expect(
				response.parse(
					await (await send(request(await read(actor), verb), actor)).json(),
				),
			).toEqual(accepted);
			expect(effects.filter((v) => v === verb)).toHaveLength(1);
		}
		version++;
		expect((await send(request(second, "reject"), reviewer)).status).toBe(409);
		expect(request(await read(), "execute").idempotencyKey).not.toEqual(
			execute.idempotencyKey,
		);
		active = false;
		expect((await fetch(url, { headers })).status).toBe(401);
		expect((await send(execute)).status).toBe(401);
		expect(effects).toHaveLength(9);
	} finally {
		server.closeAllConnections();
		server.close();
		await runtime.close();
		await rm(home, { recursive: true, force: true });
	}
});
