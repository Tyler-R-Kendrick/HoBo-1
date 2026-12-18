import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReleaseActionRequest } from "@hobo/cd-core/service";
import { releaseOperator } from "@hobo-labs/platform-sdk/operators";
import { expect, it } from "vitest";
import { z } from "zod";
import { startCdListener } from "../src/cd-listener.js";
import { openCdRuntime } from "../src/cd-runtime.js";
import { createComposedHoboCli } from "../src/cli.js";
import {
	app,
	approver,
	argv,
	parity,
	proposer,
	revision,
} from "./support/cd-parity.js";
import { stdioMatrix } from "./support/cd-parity-stdio.js";

const result = z.object({
	reason: z.string(),
	operationId: z.string().optional(),
});
function client(origin: string, cwd: string) {
	let actor = "author";
	const endpoint = "https://operator.example.test";
	const cli = createComposedHoboCli({
		cdOperator: {
			credentials: {
				resolve: async (ref, scope) => {
					if (
						ref !== "owner://HOBO_CD_OPERATOR_SESSION" ||
						scope !== "cd-operator"
					)
						throw new Error("Unexpected session");
					return { token: JSON.stringify({ origin: endpoint, token: actor }) };
				},
			},
			fetch: async (input, init) => {
				const req = new Request(input, init);
				const url = new URL(req.url);
				if (
					url.origin !== endpoint ||
					req.headers.get("authorization") !== `Bearer ${actor}`
				)
					throw new Error("Session mismatch");
				return fetch(origin + url.pathname + url.search, {
					method: req.method,
					headers: req.headers,
					signal: req.signal,
					redirect: "manual",
					...(req.method === "POST" ? { body: await req.text() } : undefined),
				});
			},
		},
	});
	const transport = async (path: string, init: RequestInit) => {
		const headers = new Headers(init.headers);
		headers.set("authorization", `Bearer ${actor}`);
		return fetch(origin + path, { ...init, headers });
	};
	const sdk = releaseOperator({
		app,
		deadlineMs: Date.now() + 120000,
		signal: new AbortController().signal,
		transport,
	});
	return {
		sdk,
		actAs: (name: string) => {
			actor = name;
		},
		cli: (args: readonly string[]) =>
			cli.run(["cd", ...args], { cwd, env: {} }),
		read: (path: string) => transport(`/v1/cd/${path}`, { method: "GET" }),
		command: async (request: ReleaseActionRequest) =>
			result.parse(
				await (
					await transport(`/v1/cd/actions/${request.verb}`, {
						method: "POST",
						body: JSON.stringify(request),
						headers: { "content-type": "application/json" },
					})
				).json(),
			),
	};
}
it("matches scoped release reads, decisions, durable receipts and actors across the operator transports", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "hobo-parity-"));
	try {
		const runtime = await openCdRuntime({
			cwd,
			home: cwd,
			env: {},
			simulate: true,
		});
		if (!runtime.ok) throw new Error("Runtime unavailable");
		try {
			const world = await parity(runtime.value, "http://127.0.0.1");
			const { host } = world;
			if (!host.handleOperatorAction) throw new Error("Missing command mount");
			const listener = await startCdListener({
				host: "127.0.0.1",
				port: 0,
				access: { kind: "loopback" },
				service: host.service,
				simulated: true,
				refusals: [],
				api: host,
				handleOperatorAction: host.handleOperatorAction,
			});
			try {
				const c = client(listener.url, cwd);
				const draft = [
					"propose",
					"--app",
					app,
					"--subject",
					world.id,
					"--target-id",
					world.targetId,
					"--expected-version",
					"3",
					"--reason",
					"Review release",
					"--preview",
					"--json",
				];
				const proposed = world.commands.find((c) => c.verb === "propose");
				if (!proposed) throw Error("Missing proposal");
				for (const [actor, key] of [
					["author", proposed.idempotencyKey],
					["assistant", world.agentKey],
				] as const) {
					c.actAs(actor);
					const preview = await c.cli(draft);
					expect(preview.exitCode).toBe(0);
					expect(JSON.parse(preview.stdout)).toMatchObject({
						reason: "INSPECTED",
						preview: {
							planDigest: world.planDigest,
							targetId: world.targetId,
							idempotencyKey: key,
						},
					});
				}
				expect(world.agentKey).not.toEqual(proposed.idempotencyKey);
				expect((await c.cli(argv(proposed))).exitCode).not.toBe(0);
				c.actAs("outsider");
				const refused = await c.cli(draft);
				expect(JSON.parse(refused.stdout)).toMatchObject({ reason: "DENIED" });
				expect(refused.stdout).not.toContain(world.planDigest);
				expect(world.writes).toHaveLength(0);
				c.actAs("author");
				const sdkReads = [
					() => c.sdk.list(),
					() => c.sdk.release(world.id),
					() => c.sdk.plan(world.planDigest),
					() => c.sdk.operation(world.operationId),
				];
				for (const [i, read] of world.reads.entries()) {
					const run = sdkReads[i];
					if (!run) throw new Error("Missing SDK read");
					for (const valid of [true, false]) {
						c.actAs(valid ? "author" : "outsider");
						const api = await c.read(read.path);
						const sdk = await run();
						const cli = await c.cli([...read.args, "--json"]);
						for (const wire of [
							await api.text(),
							JSON.stringify(sdk),
							cli.stdout,
						]) {
							expect(wire, read.path).not.toContain("Bearer");
							if (valid) {
								expect(wire, read.path).toContain(read.identity);
								if (i > 0) {
									expect(wire).toContain(revision);
									expect(wire).toContain("approve");
								}
							} else expect(wire).not.toContain(world.id);
						}
						if (valid) {
							expect(sdk.ok).toBe(true);
							expect(cli.exitCode).toBe(i === 0 ? 0 : 1);
						}
					}
				}
				for (const command of world.commands) {
					const { verb } = command;
					const actor =
						verb === "approve" || verb === "reject" ? approver : proposer;
					const before = world.writes.length;
					c.actAs(actor.id);
					const api = await c.command(command);
					const sdk = await c.sdk.action(command);
					const cli = await c.cli(argv(command));
					expect(api.reason, verb).toBe(
						verb === "inspect-source" ? "INSPECTED" : "ACCEPTED",
					);
					expect(sdk.ok, verb).toBe(true);
					expect(
						"response" in sdk ? result.parse(sdk.response) : sdk,
						verb,
					).toEqual(api);
					expect(result.parse(JSON.parse(cli.stdout)), verb).toEqual(api);
					expect(cli.exitCode).toBe(0);
					if (verb !== "inspect-source") {
						expect(world.writes.at(-1)).toEqual({
							actor,
							verb,
							operationId: api.operationId,
						});
						expect(world.writes.length).toBe(before + 1);
					}
					c.actAs("outsider");
					expect((await c.command(command)).reason, verb).toBe("DENIED");
					const denied = await c.sdk.action(command);
					expect(denied.ok).toBe(false);
					expect("reason" in denied ? denied.reason : "").toBe("DENIED");
					const blocked = await c.cli(argv(command));
					expect(result.parse(JSON.parse(blocked.stdout))).toEqual({
						reason: "DENIED",
					});
					expect(blocked.exitCode).not.toBe(0);
				}
				expect(world.writes).toHaveLength(10);
				const approve = world.commands.find(
					(command) => command.verb === "approve",
				);
				if (approve?.verb !== "approve") throw new Error("Missing approval");
				c.actAs(proposer.id);
				expect(
					(await c.command({ ...approve, idempotencyKey: "self" })).reason,
				).toBe("SELF_APPROVAL");
				c.actAs(approver.id);
				expect(
					(
						await c.command({
							...approve,
							idempotencyKey: "stale",
							expectedVersion: 2,
						})
					).reason,
				).toBe("STALE_PLAN");
				const allowed = await stdioMatrix(world, cwd, "valid");
				expect(allowed.rows).toHaveLength(15);
				expect(
					allowed.rows
						.filter((row) => !row.result.isError)
						.map((row) => row.id),
				).toEqual([4, 6]);
				expect(allowed.audit.sort()).toEqual(["ACCEPTED", "INSPECTED"]);
				expect(JSON.stringify(allowed.rows)).toContain(revision);
				for (const scope of [
					"wrong-app",
					"wrong-tenant",
					"untrusted-input",
				] as const) {
					const denied = await stdioMatrix(world, cwd, scope);
					expect(denied.rows).toHaveLength(15);
					expect(denied.rows.every((row) => row.result.isError)).toBe(true);
					expect(denied.audit).toEqual([]);
					expect(JSON.stringify(denied)).not.toContain(world.id);
				}
				world.control.active = false;
				expect((await c.command(approve)).reason).toBe("UNAUTHENTICATED");
				const revoked = await stdioMatrix(world, cwd, "valid");
				expect(revoked.rows.every((row) => row.result.isError)).toBe(true);
				expect(world.writes).toHaveLength(11);
				expect(world.writes.at(-1)).toMatchObject({
					actor: { kind: "agent", delegatedBy: proposer },
					verb: "propose",
				});
			} finally {
				await listener.close();
			}
		} finally {
			await runtime.value.close();
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
