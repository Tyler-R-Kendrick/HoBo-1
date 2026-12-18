import { readFile } from "node:fs/promises";

import {
	agent,
	CapabilityDeniedError,
	createWorkflowEngine,
	workflowName,
	workflowRunId,
} from "@hobo/runtime-core";
import { replayRun } from "@hobo/runtime-core/replay";
import { describe, expect, it } from "vitest";

import {
	opsAgent,
	parseOrderCommand,
	TOKEN_PROVIDER,
	TOKEN_SCOPE,
} from "../src/agent.js";

describe("durable-agent", () => {
	it("parses at the boundary: a derived OrderCommand or a typed refusal", () => {
		expect(parseOrderCommand({ orderId: " ord-7 " }).orderId).toBe("ord-7");
		expect(() => parseOrderCommand({ orderId: "" })).toThrow(TypeError);
		expect(() => parseOrderCommand("ord-7")).toThrow(TypeError);
	});

	it("runs the ops agent: brokered token, journaled tool step, order.Written event", async () => {
		const engine = createWorkflowEngine();
		const handle = await engine.start(
			opsAgent,
			parseOrderCommand({ orderId: "ord-1" }),
		);

		expect(handle.status).toBe("completed");
		expect(handle.result?.orderId).toBe("ord-1");
		expect(handle.result?.tokenRef).toBe(
			`stub://${TOKEN_PROVIDER}/${TOKEN_SCOPE}`,
		);

		const journal = await engine.journal(handle.runId);
		expect(journal.map((event) => event.type)).toContain("order.Written");
		const toolStep = journal.find(
			(event) =>
				event.type === "run.StepCompleted" &&
				(event.data as { name?: string }).name === "tool:writeOrder",
		);
		expect(toolStep).toBeDefined();
	});

	it("survives a host crash: resumes from the journal without re-running the tool", async () => {
		const engine = createWorkflowEngine();
		const runId = workflowRunId("run-1");
		let toolCalls = 0;
		let crashed = false;
		const flaky = agent<{ orderId: string }, string>({
			name: workflowName("flaky-ops"),
			tools: [
				{
					name: "writeOrder",
					run() {
						toolCalls += 1;
						return "written";
					},
				},
			],
			async run(ctx, input) {
				const written = (await ctx.tool("writeOrder", input)) as string;
				if (!crashed) {
					crashed = true;
					throw new Error("SIMULATED_HOST_CRASH");
				}
				return written;
			},
		});

		await expect(
			engine.start(flaky, { orderId: "ord-9" }, { runId }),
		).rejects.toThrow("SIMULATED_HOST_CRASH");
		expect(toolCalls).toBe(1);

		const restarted = createWorkflowEngine({ store: engine.store });
		const handle = await restarted.resume(flaky, runId, {
			orderId: "ord-9",
		});

		expect(handle.status).toBe("completed");
		expect(handle.result).toBe("written");
		expect(toolCalls).toBe(1);
	});

	it("replay == live under the existing replay engine", async () => {
		const engine = createWorkflowEngine();
		const command = parseOrderCommand({ orderId: "ord-2" });
		const handle = await engine.start(opsAgent, command);
		expect(handle.status).toBe("completed");

		const replay = await replayRun(
			engine.store,
			handle.runId,
			engine.toReplayDefinition(opsAgent),
			command,
		);

		expect(replay.report.mode).toBe("replay");
		expect(replay.state).toEqual(handle.result);
	});

	it("denies an undeclared broker token with a typed capability denial", async () => {
		const engine = createWorkflowEngine();
		const unauthorized = agent<null, unknown>({
			name: workflowName("unauthorized-ops"),
			async run(ctx) {
				return ctx.token({ provider: TOKEN_PROVIDER, scope: TOKEN_SCOPE });
			},
		});

		let denial: unknown;
		try {
			await engine.start(unauthorized, null);
		} catch (error) {
			denial = error;
		}

		expect(denial).toBeInstanceOf(CapabilityDeniedError);
		expect((denial as CapabilityDeniedError).capability).toBe(
			`token:${TOKEN_PROVIDER}`,
		);
	});

	it("mints exactly the broker token the pact contract pins", async () => {
		const pact = JSON.parse(
			await readFile(
				new URL(
					"../contracts/pacts/agent-to-token-broker.pact.json",
					import.meta.url,
				),
				"utf8",
			),
		) as {
			interactions: {
				request: { body: unknown };
				response: { body: { ref: string } };
			}[];
		};
		const interaction = pact.interactions[0];
		expect(interaction?.request.body).toEqual({
			provider: TOKEN_PROVIDER,
			scope: TOKEN_SCOPE,
		});

		const engine = createWorkflowEngine();
		const handle = await engine.start(
			opsAgent,
			parseOrderCommand({ orderId: "ord-3" }),
		);
		expect(handle.result?.tokenRef).toBe(interaction?.response.body.ref);
	});
});
