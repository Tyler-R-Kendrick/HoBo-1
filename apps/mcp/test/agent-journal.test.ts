import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { createHoboCli } from "@hobo/commands";
import { expect, it, vi } from "vitest";
import { parseObservationPage } from "../src/_generated/cue/mcp_observations/parse.js";
import { ObservationRowSchema } from "../src/_generated/observation_page_pb.js";
import { createAgentProjections } from "../src/agent-journal.js";
import { restrictMonitoring } from "../src/monitoring.js";
import { createHoboMcpServer } from "../src/server.js";
import { authGranting } from "./helpers.js";

const taskDigest = "a".repeat(64);
const privateText = "canary";
function observer(tenant = "acme") {
	return restrictMonitoring(
		authGranting(["agent-activity", "agent-usage", "agent-deliveries"], {
			tenant,
		}),
		{
			profile: "governance-observer",
			camp: "prod",
			cwd: "/yard",
			version: "v1",
			isCurrent: () => true,
		},
	);
}
function scenario() {
	const auth = observer();
	const task = {
		tenant: "acme",
		role: privateText,
		version: "1",
		policy: "p",
		trigger: privateText,
		revision: privateText,
	};
	const initial = {
		taskDigest,
		state: "queued",
		eventDigest: taskDigest,
		sequence: 1,
		epoch: 1,
	};
	const snapshots = Array.from({ length: 26 }, (_, i) => ({
		...initial,
		state: i % 2 === 0 ? "authorizing" : "waiting",
		sequence: i + 2,
		eventDigest: (i + 2).toString(16).padStart(64, "0"),
	}));
	const consume = vi.fn(async () => snapshots);
	const authorize = vi.fn(() => true);
	const delivery = {
		taskDigest,
		worker: privateText,
		epoch: 1,
		leaseUntil: 1000,
	};
	const attempt = {
		taskDigest,
		adapter: privateText,
		model: privateText,
		epoch: 1,
		attempt: 1,
		inputTokens: 10,
		outputTokens: 21,
	};
	const operation = {
		taskDigest,
		policy: "p",
		state: "confirmed",
		decisionDigest: "d".repeat(64),
		operationDigest: "e".repeat(64),
		receiptDigest: "f".repeat(64),
		proposalDigest: "b".repeat(64),
	};
	const definition = {
		...task,
		profile: "operation",
		capabilities: [privateText],
	};
	const runtime = {
		initialAgentCheckpoint: () => initial,
		parseAgentCheckpoint: (value: typeof initial) => {
			const record = [initial, ...snapshots].find(
				(row) => JSON.stringify(row) === JSON.stringify(value),
			);
			if (!record) throw new Error("Unknown journal row");
			return record;
		},
		parseAgentDefinition: () => definition,
		parseAgentDelivery: () => delivery,
		parseAgentAttempt: () => attempt,
		parseAgentOperation: () => operation,
	};
	const inspect = vi.fn(async () => snapshots.at(-1) ?? initial);
	const projections = createAgentProjections(auth, {
		runtime,
		task,
		definition,
		authorize,
		observedAtMs: 500,
		history: { consume, inspect },
		attempts: async () => [attempt],
		deliveries: async () => [
			{
				tenant: "acme",
				seq: 2,
				type: "agent.WorkFailed",
				data: delivery,
				meta: { at: 123 },
			},
		],
		operations: async () => [operation],
	});
	const server = createHoboMcpServer({ cli: createHoboCli(), projections });
	const read = async (name: string, args: string[] = []) =>
		parseObservationPage((await server.callTool(name, { args }, auth)).output);
	return {
		auth,
		server,
		read,
		consume,
		inspect,
		snapshots,
		authorize,
		attempt,
	};
}
it("links scoped history pages to usage, approvals, receipts and failed delivery without exposing journal fields", async () => {
	const { read } = scenario();
	const first = await read("agent-activity");
	const next = await read("agent-activity", [first.cursor ?? ""]);
	const usage = await read("agent-usage");
	const delivery = await read("agent-deliveries");
	const pages = [first, next, usage, delivery];
	expect(first.rows).toHaveLength(25);
	expect(next.rows?.[0]?.parentRef).toBe(first.rows?.at(-1)?.spanRef);
	expect(next.rows?.at(-1)?.state).toBe("resolved");
	expect(usage.rows?.[0]?.amount).toBe(31);
	expect(delivery.rows?.[0]).toMatchObject({
		state: "failed",
		observedAtMs: 123,
	});
	expect(
		pages
			.flatMap((page) => page.rows)
			.every((row) => row?.traceRef === taskDigest),
	).toBe(true);
	expect(JSON.stringify(pages)).not.toContain(privateText);
});
it("rejects cross-tenant access, mixed tasks, moving snapshots and mid-read withdrawal", async () => {
	const { server, auth, read, consume, attempt, snapshots, authorize } =
		scenario();
	expect(
		(await server.callTool("agent-activity", {}, observer("other"))).ok,
	).toBe(false);
	expect(consume).not.toHaveBeenCalled();
	attempt.taskDigest = "c".repeat(64);
	expect((await server.callTool("agent-usage", {}, auth)).ok).toBe(false);
	const first = await read("agent-activity");
	const last = snapshots.pop();
	expect(
		(
			await server.callTool(
				"agent-activity",
				{ args: [first.cursor ?? ""] },
				auth,
			)
		).ok,
	).toBe(false);
	if (last) snapshots.push(last);
	consume.mockImplementationOnce(async () => {
		authorize.mockReturnValue(false);
		return snapshots;
	});
	expect((await server.callTool("agent-activity", {}, auth)).ok).toBe(false);
});

it("stops before inspecting history after cancellation or an oversized result", async () => {
	const { auth, server, consume, inspect, snapshots } = scenario();
	const cancel = new AbortController();
	consume.mockImplementationOnce(async () => {
		cancel.abort();
		return snapshots;
	});
	expect(
		(
			await server.callTool("agent-activity", {}, auth, {
				signal: cancel.signal,
			})
		).ok,
	).toBe(false);
	consume.mockImplementationOnce(async () => [
		...snapshots,
		...snapshots,
		...snapshots,
		...snapshots,
	]);
	expect((await server.callTool("agent-activity", {}, auth)).ok).toBe(false);
	expect(inspect).not.toHaveBeenCalled();
});

it.each(["cancelled", "superseded"])(
	"retains the %s checkpoint alongside its summary",
	async (terminal) => {
		const { snapshots, read } = scenario();
		const phases = [
			"authorizing",
			"waiting",
			"authorizing",
			"ready",
			"running",
			"proposed",
			terminal,
		];
		snapshots.splice(phases.length);
		for (const [i, cp] of snapshots.entries()) cp.state = phases[i] ?? "";
		const page = await read("agent-activity");
		expect(page.rows?.map((row) => row.agentPhase)).toEqual([
			"queued",
			...phases,
			undefined,
		]);
		const row = page.rows?.at(-2);
		expect(row?.state).toBe("unknown");
		const bytes = toBinary(
			ObservationRowSchema,
			create(ObservationRowSchema, row),
		);
		expect(fromBinary(ObservationRowSchema, bytes).agentPhase).toBe(terminal);
	},
);

it("rejects phases from other sources", async () => {
	const auth = observer();
	const server = createHoboMcpServer({
		cli: createHoboCli(),
		projections: {
			"agent-usage": async () => ({
				rows: [
					{
						seq: 1,
						state: "running",
						agentPhase: "ready",
						observedAtMs: 1,
						evidence: taskDigest,
					},
				],
				more: false,
			}),
		},
	});
	expect((await server.callTool("agent-usage", {}, auth)).code).toBe(
		"MCP_INVALID_PROJECTION",
	);
});
