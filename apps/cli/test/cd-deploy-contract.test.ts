/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof -- SAFETY: the PACT verifier walks the provider's JSON envelope by path; values are only checked for presence. */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runCdDeploySubcommand } from "../src/cd-deploy.js";
import { runCdReleaseCommand } from "../src/cd-release-cli.js";
import { createComposedHoboCli } from "../src/cli.js";
import {
	FREIGHT,
	fakeCd,
	host,
	promotion,
	refusal,
} from "./support/cd-fakes.js";
import {
	candidate,
	operatorFixture,
	plan,
	release,
	target,
} from "./support/cd-release-operator.js";

type Interaction = Readonly<{
	description: string;
	providerState: Parameters<typeof fakeCd>[0];
	request: Readonly<{ args: string[]; flags: Record<string, unknown> }>;
	response: Readonly<Record<string, unknown>>;
	reads: readonly string[];
}>;

// public-contract: the hobo-deploy-cd PACT (consumer: hobo-mcp/agents; provider: hobo deploy).
const HOBO_DEPLOY_CD_PACT = Object.freeze({
	consumer: { name: "hobo-mcp" },
	provider: { name: "hobo-deploy-cd" },
	metadata: { pactSpecification: { version: "3.0.0" } },
	interactions: [
		{
			description: "a promotion request is accepted",
			providerState: {
				freight: { getByAlias: () => FREIGHT },
				promotions: { promote: () => ({ ok: true, value: promotion() }) },
			},
			request: {
				args: ["promote", "brave-otter"],
				flags: { camp: "edge/prod", format: "json" },
			},
			response: { ok: true, status: "ok", code: "HOBO_CD_PROMOTION_REQUESTED" },
			reads: [
				"command",
				"subcommand",
				"simulated",
				"promotion.promotionId",
				"promotion.state",
			],
		},
		{
			description: "a promotion is refused by lineage",
			providerState: {
				freight: { getByAlias: () => FREIGHT },
				promotions: {
					promote: () =>
						refusal("lineage-unsatisfied", "Qualify upstream first."),
				},
			},
			request: {
				args: ["promote", "brave-otter"],
				flags: { camp: "edge/prod", format: "json" },
			},
			response: { ok: false, status: "refused", code: "lineage-unsatisfied" },
			reads: [
				"command",
				"subcommand",
				"reasons.0.code",
				"reasons.0.remediation",
			],
		},
		{
			description: "an unknown subcommand is a usage error with next steps",
			providerState: {},
			request: { args: ["freight", "explode"], flags: {} },
			response: { ok: false, status: "usage", code: "HOBO_DEPLOY_USAGE" },
			reads: ["command", "subcommand"],
		},
	] satisfies Interaction[],
});

function at(value: unknown, path: string): unknown {
	return path.split(".").reduce<unknown>((v, key) => {
		if (v === null || typeof v !== "object") return undefined;
		return (v as Record<string, unknown>)[key];
	}, value);
}

describe("PACT hobo-mcp → hobo-deploy-cd", () => {
	for (const interaction of HOBO_DEPLOY_CD_PACT.interactions) {
		it(interaction.description, async () => {
			const out = await runCdDeploySubcommand(
				host(fakeCd(interaction.providerState)),
				interaction.request.args,
				interaction.request.flags,
			);
			expect(out).toMatchObject(interaction.response);
			for (const path of interaction.reads)
				expect(at(out.data, path), path).not.toBeUndefined();
			if (out.ok === false) expect(out.remediation?.length).toBeGreaterThan(0);
		});
	}
});

describe("release operator commands", () => {
	it("waits for a reviewed recovery receipt and never retries an uncertain write", async () => {
		async function delayedReceipt(delayMs: number) {
			const op = operatorFixture();
			op.actor("responder");
			const dispatch = op.client.fetch;
			if (!dispatch) throw new Error("Missing operator transport");
			const committed = Promise.withResolvers<void>();
			const result = runCdReleaseCommand(
				[
					"recover",
					"--app",
					"checkout",
					"--subject",
					release,
					"--expected-version",
					"2",
					"--plan-digest",
					plan,
					"--reason",
					"reviewed",
					"--idempotency-key",
					"restore",
					"--reviewed",
					"--json",
				],
				{
					...op.client,
					env: {},
					cwd: process.cwd(),
					async fetch(input, init) {
						const receipt = await dispatch(input, init);
						committed.resolve();
						await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
						return receipt;
					},
				},
			);
			await committed.promise;
			await vi.advanceTimersByTimeAsync(delayMs);
			const output = await result;
			expect(op.effects).toHaveLength(1);
			expect(op.history).toEqual(["POST /v1/cd/actions/recover"]);
			return output;
		}
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			expect(await delayedReceipt(16_000)).toMatchObject({
				exitCode: 0,
				stdout: expect.stringContaining("ACCEPTED"),
			});
			expect(await delayedReceipt(60_001)).toMatchObject({
				exitCode: 3,
				stdout: expect.stringContaining("UNKNOWN_OUTCOME"),
			});
		} finally {
			vi.useRealTimers();
		}
	});
	it("runs an independently reviewed external release from an empty directory and replays one lost receipt across restart", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "cd-operator-"));
		try {
			const op = operatorFixture();
			const cli = createComposedHoboCli({ cdOperator: op.client });
			const run = (...argv: string[]) =>
				cli.run(["cd", ...argv, "--json"], { cwd, env: {} });
			const write = (verb: string, id: string, key = verb) => [
				verb,
				"--app",
				"checkout",
				"--subject",
				id,
				"--expected-version",
				verb === "propose"
					? "0"
					: verb === "execute" || verb === "recover"
						? "2"
						: "1",
				"--reason",
				"reviewed",
				"--idempotency-key",
				key,
				"--reviewed",
			];
			const planAction = (verb: string, key = verb) => [
				...write(verb, release, key),
				"--plan-digest",
				plan,
			];
			const inspected = await cli.run(
				["cd", "inspect-source", "--app", "checkout", "--subject", "npm"],
				{ cwd, env: {} },
			);
			expect(inspected.exitCode).toBe(0);
			expect(inspected.stdout).toContain(`Candidate ${candidate}`);
			expect(inspected.stdout).toContain(`Release ${release}`);
			expect(inspected.stdout).toContain(
				`hobo cd adopt --app checkout --subject npm --candidate-id ${candidate}`,
			);
			expect(op.effects).toHaveLength(0);
			expect(
				(
					await run(
						"inspect-source",
						"--app",
						"checkout",
						"--subject",
						"external",
						"--subscription",
						"npm",
					)
				).stdout,
			).toContain("INSPECTED");
			expect(
				(await run(...write("adopt", "npm"), "--candidate-id", candidate))
					.stdout,
			).toContain("ACCEPTED");
			expect(
				(await run("releases", "list", "--app", "checkout")).stdout,
			).toContain(release);
			expect((await run("releases", "show", release)).stdout).toContain(
				"2.4.0",
			);
			expect(
				(await run(...write("propose", release), "--target-id", target)).stdout,
			).toContain(plan);
			expect(await run("plans", "preview", plan)).toMatchObject({
				exitCode: 1,
				stdout: expect.stringContaining("APPROVAL_REQUIRED"),
			});
			op.actor("runner");
			expect(await run(...planAction("execute", "premature"))).toMatchObject({
				exitCode: 1,
				stdout: expect.stringContaining("APPROVAL_REQUIRED"),
			});
			op.actor("reviewer");
			expect((await run(...planAction("approve"))).stdout).toContain(
				"ACCEPTED",
			);
			op.actor("runner");
			op.drop();
			const lost = await run(...planAction("execute"));
			expect(lost).toMatchObject({
				exitCode: 3,
				stdout: expect.stringContaining("UNKNOWN_OUTCOME"),
			});
			expect(JSON.stringify(lost)).not.toContain("CANARY");
			op.restart();
			const [operation] = op.effects.filter(
				(c) => c.request.verb === "execute",
			);
			if (!operation) throw new Error("Missing durable operation");
			const retries = await Promise.all(
				Array.from({ length: 10 }, () => run(...planAction("execute"))),
			);
			expect(new Set(retries.map((r) => r.stdout)).size).toBe(1);
			expect(retries[0]).toMatchObject({
				exitCode: 0,
				stdout: expect.stringContaining(operation.operationId),
			});
			expect(
				op.effects.filter((c) => c.request.verb === "execute"),
			).toHaveLength(1);
			for (const [state, exitCode] of [
				["accepted", 0],
				["uncertain", 3],
				["running", 3],
				["cancelled", 1],
			] as const) {
				op.state(state);
				expect(
					await run("operations", "show", operation.operationId),
				).toMatchObject({ exitCode, stdout: expect.stringContaining(state) });
			}
			op.actor("runner");
			for (const verb of ["pause", "resume", "retry"])
				expect((await run(...planAction(verb))).stdout).toContain("ACCEPTED");
			op.actor("responder");
			expect(
				(
					await run(
						...write("resolve-uncertain", operation.operationId),
						"--plan-digest",
						plan,
						"--evidence-digest",
						candidate,
						"--outcome",
						"accepted",
					)
				).stdout,
			).toContain("ACCEPTED");
			op.state("accepted");
			const recovered = await run(...planAction("recover"));
			const last = op.effects.at(-1);
			if (!last) throw new Error("Missing recovery");
			expect(recovered.stdout).toContain(last.operationId);
			expect(
				(await run("operations", "show", last.operationId)).stdout,
			).toContain("2.3.0");
			op.actor("reviewer");
			expect((await run(...planAction("reject"))).stdout).toContain("ACCEPTED");
			expect(readdirSync(cwd)).toEqual([]);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
	it("displays scoped step outcomes and refuses invalid progress or an unlinked health claim", async () => {
		const op = operatorFixture();
		const run = (rolloutStatus: string, linked = true, json = false) => {
			const step = {
				targetId: target,
				stepId: "publish",
				memberKey: "web",
				revision: "v1",
				evidenceRefs: [],
				dependencyIds: [],
				rolloutStatus,
				operationId: linked ? candidate : undefined,
			};
			const value = {
				v: 1,
				app: "checkout",
				version: "1.0.0",
				releaseId: release,
				planId: plan,
				generation: 1,
				desired: [step],
			};
			return runCdReleaseCommand(
				["plans", "show", plan, ...(json ? ["--json"] : [])],
				{
					...op.client,
					env: {},
					cwd: process.cwd(),
					fetch: async () => Response.json({ ok: true, value }),
				},
			);
		};
		expect(await run("PENDING")).toMatchObject({
			exitCode: 3,
			stderr: expect.stringContaining(
				`step publish PENDING operation ${candidate}`,
			),
		});
		expect(await run("POLICY", false)).toMatchObject({
			exitCode: 1,
			stderr: expect.stringContaining("step publish POLICY"),
		});
		expect(await run("HEALTH_BREACH", true, true)).toMatchObject({
			exitCode: 1,
			stdout: expect.stringContaining('"rolloutStatus":"HEALTH_BREACH"'),
		});
		expect((await run("READY")).exitCode).toBe(0);
		for (const bad of [await run("READY", false), await run("private-code")]) {
			expect(bad.exitCode).toBe(1);
			expect(bad.stdout + bad.stderr).not.toMatch(/READY|private-code/);
		}
	});
	it("only polls pending reads and rejects stale or unrelated observations", async () => {
		const op = operatorFixture();
		const pending = {
			v: 1,
			app: "checkout",
			version: "2.4.0",
			releaseId: release,
			operationId: candidate,
			planId: plan,
			state: "running",
			stateVersion: 1,
			desired: [
				{
					targetId: target,
					stepId: "publish",
					memberKey: "web",
					revision: "2.4.0",
					operationId: candidate,
					evidenceRefs: [],
					dependencyIds: [],
				},
			],
		};
		const verified = {
			...pending,
			state: "accepted",
			stateVersion: 2,
			health: "healthy",
			observed: { targetId: target, revision: "2.4.0", observedAt: 1234 },
		};
		type Snapshot = typeof pending & {
			withdrawn?: boolean;
			observed?: typeof verified.observed;
		};
		const run = async (
			initial: Snapshot,
			final: Snapshot,
			reads: number,
			exitCode: number,
		) => {
			const requests: string[] = [];
			const result = runCdReleaseCommand(
				["operations", "show", candidate, "--wait", "2", "--json"],
				{
					...op.client,
					env: {},
					cwd: process.cwd(),
					fetch: async (input, init) => {
						const request = new Request(input, init);
						requests.push(`${request.method} ${request.url}`);
						return Response.json({
							ok: true,
							value: requests.length === 1 ? initial : final,
						});
					},
				},
			);
			await vi.advanceTimersByTimeAsync(2100);
			const output = await result;
			expect(requests).toEqual(
				Array.from(
					{ length: reads },
					() =>
						`GET https://operator.example.test/v1/cd/operations/${candidate}`,
				),
			);
			expect(output.exitCode).toBe(exitCode);
			return output.stdout;
		};
		vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
		try {
			expect(await run(pending, verified, 2, 0)).toContain("healthy");
			const queued = {
				...pending,
				stepId: "publish",
				targetId: target,
				desired: pending.desired.map((step) => ({
					...step,
					rolloutStatus: "PENDING",
				})),
			};
			const ready = {
				...queued,
				state: "accepted",
				stateVersion: 3,
				evidenceDigest: plan,
				desired: queued.desired.map((step) => ({
					...step,
					rolloutStatus: "READY",
				})),
			};
			expect(await run(queued, ready, 2, 0)).toContain("READY");
			await run(
				queued,
				{
					...ready,
					desired: ready.desired.map((step) => ({
						...step,
						operationId: plan,
					})),
				},
				2,
				3,
			);
			expect(await run(pending, pending, 2, 3)).toContain("running");
			expect(
				await run({ ...pending, state: "uncertain" }, verified, 1, 3),
			).toContain("uncertain");
			expect(
				await run({ ...pending, withdrawn: true }, verified, 1, 1),
			).toContain("withdrawn");
			expect(
				await run(pending, { ...verified, stateVersion: 0 }, 2, 1),
			).toContain("UNAVAILABLE");
			expect(
				await run(pending, { ...verified, releaseId: target }, 2, 1),
			).toContain("UNAVAILABLE");
			await run(
				pending,
				{ ...verified, observed: { ...verified.observed, targetId: release } },
				2,
				3,
			);
		} finally {
			vi.useRealTimers();
		}
	});
	it("rejects invalid argv before resolving credentials, suppresses transport text, and never prompts", async () => {
		const op = operatorFixture();
		const client = { ...op.client, env: {}, cwd: process.cwd() };
		const execute = [
			"actions",
			"execute",
			"--app",
			"checkout",
			"--subject-id",
			plan,
			"--expected-generation",
			"1",
			"--plan-digest",
			plan,
			"--idempotency-key",
			"id",
			"--reason",
			"ready",
		];
		const reviewed = [...execute, "--reviewed"];
		for (const argv of [
			execute,
			[...reviewed, "--app", "other"],
			[...reviewed, "--expected-version", "2"],
			[...reviewed, "--unknown"],
			reviewed.map((a) => (a === plan ? "latest" : a)),
			reviewed.map((a) => (a === "ready" ? "Bearer CANARY_TOKEN" : a)),
			["releases", "show", "latest"],
			["plans", "show", plan, "--json"],
			["plans", "show", plan, "--wait", "1"],
			[...reviewed, "--wait", "1"],
			...["01", "1.5", "301", "0", "-1", "yes"].map((wait) => [
				"operations",
				"show",
				candidate,
				"--wait",
				wait,
			]),
		]) {
			const result = await runCdReleaseCommand([...argv, "--json"], client);
			expect(result).toMatchObject({
				exitCode: 1,
				stdout: expect.stringContaining("INVALID_REQUEST"),
			});
			expect(result.stdout).not.toContain("CANARY");
		}
		expect(
			(await runCdReleaseCommand(["releases", "--help"], client)).stdout,
		).toContain("resolve-uncertain");
		expect(op.history).toEqual([]);
		expect(
			await runCdReleaseCommand(["releases", "list"], {
				...client,
				credentials: {
					resolve: async () => {
						throw new Error("CANARY");
					},
				},
			}),
		).toMatchObject({
			exitCode: 1,
			stderr: expect.stringContaining("UNAUTHENTICATED"),
		});
		expect(
			(await runCdReleaseCommand(["releases", "list"], client)).stdout,
		).toContain(release);
	});
});
