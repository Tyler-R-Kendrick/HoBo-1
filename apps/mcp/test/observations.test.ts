import { createHoboCli } from "@hobo/commands";
import { expect, it, vi } from "vitest";
import { parseObservationPage } from "../src/_generated/cue/mcp_observations/parse.js";
import {
	createObservationBudget,
	type ObservationBudget,
} from "../src/index.js";
import { restrictMonitoring } from "../src/monitoring.js";
import type { ObservationProjection } from "../src/observations.js";
import { createHoboMcpServer } from "../src/server.js";
import { authGranting } from "./helpers.js";

const source = "governance-drift";
const row = {
	seq: 1,
	evidence: "a".repeat(64),
	observedAtMs: 1000,
	state: "healthy",
} as const;
function setup(
	projection: ObservationProjection,
	observationBudget?: ObservationBudget,
) {
	const clock = vi.fn(() => 1000);
	const isCurrent = vi.fn(() => true);
	const run = vi.fn(async () => ({ exitCode: 0, stdout: "{}", stderr: "" }));
	const server = createHoboMcpServer({
		cli: { ...createHoboCli(), run },
		observationBudget,
		clock,
		projections: { [source]: projection },
	});
	const grant = authGranting([
		"deploy",
		"governance-audit",
		"governance-budget",
		source,
	]);
	const auth = restrictMonitoring(grant, {
		profile: "governance-observer",
		cwd: "/yard",
		camp: "prod",
		isCurrent,
	});
	return { server, auth, grant, clock, isCurrent, run };
}
it("lists only granted installed sources and binds cursors to the grant, source and expiry", async () => {
	const read = vi.fn<ObservationProjection>(async ({ after }) => ({
		rows: [{ ...row, seq: after + 1 }],
		more: after === 0,
	}));
	const { server, auth, grant, clock, run } = setup(read);
	expect(server.authorizedTools(auth)).toEqual([
		"deploy",
		source,
		"governance-audit",
	]);
	expect(server.listTools().some((t) => t.name === source)).toBe(false);
	expect((await server.callTool(source, {}, grant)).ok).toBe(false);
	const first = parseObservationPage(
		(await server.callTool(source, {}, auth)).output,
	);
	expect(first.complete).toBe(false);
	expect(read).toHaveBeenCalledWith(
		expect.objectContaining({
			camp: "prod",
			cwd: "/yard",
			tenant: "acme",
			subject: auth.subject,
			limit: 25,
			after: 0,
		}),
	);
	const cursor = first.cursor ?? "";
	const args = [cursor];
	const next = parseObservationPage(
		(await server.callTool(source, { args }, auth)).output,
	);
	expect(next.complete).toBe(true);
	expect(next.rows?.[0]?.seq).toBe(2);
	expect(
		(await server.callTool(source, { args: [cursor.replace(/^1/, "2")] }, auth))
			.code,
	).toBe("MCP_CURSOR_INVALID");
	expect((await server.callTool("governance-audit", { args }, auth)).ok).toBe(
		false,
	);
	expect((await server.callTool(source, { args }, setup(read).auth)).ok).toBe(
		false,
	);
	clock.mockReturnValue(61000);
	expect((await server.callTool(source, { args }, auth)).code).toBe(
		"MCP_CURSOR_INVALID",
	);
	expect(run).not.toHaveBeenCalled();
	expect(read).toHaveBeenCalledTimes(2);
});
it("projects only decisions for this grant and omits identifiers and raw payloads", async () => {
	const { server, auth } = setup(async () => ({ rows: [], more: false }));
	await server.callTool("deploy", { args: ["rollback", "private"] }, auth);
	await server.callTool("deploy", { args: ["status"] }, auth);
	const result = await server.callTool("governance-audit", {}, auth);
	const page = parseObservationPage(result.output);
	expect(page.rows?.map((r) => r.state)).toEqual(["denied", "allowed"]);
	expect(JSON.stringify(page)).not.toContain(auth.subject);
	expect(JSON.stringify(page)).not.toContain("private");
	const other = setup(async () => ({ rows: [], more: false })).auth;
	expect(
		parseObservationPage(
			(await server.callTool("governance-audit", {}, other)).output,
		).rows,
	).toEqual([]);
});
it("rejects invalid, over-budget and unscoped projections", async () => {
	for (const rows of [
		[{ ...row, actor: "private" }],
		[row, row],
		Array.from({ length: 26 }, (_, index) => ({ ...row, seq: index + 1 })),
	]) {
		const { server, auth } = setup(async () => ({ rows, more: false }));
		expect((await server.callTool(source, {}, auth)).code).toBe(
			"MCP_INVALID_PROJECTION",
		);
		expect((await server.callTool(source, { cwd: "/other" }, auth)).ok).toBe(
			false,
		);
	}
});
it("honors cancellation and rechecks authorization after projection", async () => {
	const cancel = new AbortController();
	const { server, auth, isCurrent } = setup(async () => {
		cancel.abort();
		isCurrent.mockReturnValue(false);
		return { rows: [row], more: false };
	});
	expect(
		(await server.callTool(source, {}, auth, { signal: cancel.signal })).code,
	).toBe("MCP_CANCELLED");
	expect(server.listTools(auth)).toEqual([]);
});
it("returns a scope denial when a projection loses its grant and throws", async () => {
	const { server, auth, isCurrent } = setup(async () => {
		isCurrent.mockReturnValue(false);
		throw new Error("private projection failure");
	});
	expect(await server.callTool(source, {}, auth)).toMatchObject({
		code: "MCP_SCOPE_DENIED",
		output: null,
	});
});
it("shares tenant subject and principal limits across servers", async () => {
	const read = vi.fn<ObservationProjection>(async () => ({
		rows: [],
		more: false,
	}));
	const budget = createObservationBudget();
	const { server, grant, clock } = setup(read, budget);
	const replacement = setup(read, budget);
	function call(subject: string, id: string, tenant = "acme") {
		const auth = restrictMonitoring(
			{ ...grant, tenant, subject, principal: { kind: "agent", id } },
			{
				profile: "governance-observer",
				cwd: "/yard",
				camp: "prod",
				isCurrent: () => true,
			},
		);
		const instance = id === "worker" ? server : replacement.server;
		return instance.callTool(source, {}, auth);
	}
	for (let i = 0; i < 10; i++)
		expect((await call("alice", "worker")).ok).toBe(true);
	expect((await call("alice", "other")).code).toBe("MCP_RATE_LIMITED");
	expect((await call("bob", "worker")).code).toBe("MCP_RATE_LIMITED");
	expect(read).toHaveBeenCalledTimes(10);
	expect((await call("alice", "worker", "beta")).ok).toBe(true);
	for (let i = 0; i < 10; i++)
		expect((await call("bob", "other")).ok).toBe(true);
	clock.mockReturnValue(2000);
	replacement.clock.mockReturnValue(2000);
	expect((await call("alice", "worker")).ok).toBe(true);
	expect((await call("alice", "third")).code).toBe("MCP_RATE_LIMITED");
});
it("pins the delegation chain across clients and permits only the same grant to resume", async () => {
	const read = vi.fn<ObservationProjection>(async ({ after }) => ({
		rows: [{ ...row, seq: after + 1 }],
		more: !after,
	}));
	const { server, grant } = setup(read);
	function client(id: string) {
		const delegatedBy = { kind: "user", id } as const;
		return restrictMonitoring(
			{ ...grant, principal: { ...grant.principal, delegatedBy } },
			{
				cwd: "/yard",
				camp: "prod",
				profile: "governance-observer",
				version: "v1",
				isCurrent: () => true,
			},
		);
	}
	const first = client("owner");
	const page = parseObservationPage(
		(await server.callTool(source, {}, first)).output,
	);
	const resume = { args: [page.cursor ?? ""] };
	expect((await server.callTool(source, resume, client("another"))).code).toBe(
		"MCP_CURSOR_INVALID",
	);
	expect(server.getAuditEvents().at(-1)?.data.effect).toBe("deny");
	expect((await server.callTool(source, resume, client("owner"))).ok).toBe(
		true,
	);
	expect(read).toHaveBeenCalledTimes(2);
	expect(read.mock.calls[1]?.[0].principal.delegatedBy?.id).toEqual("owner");
	expect(server.getAuditEvents().at(-1)?.actor.delegatedBy?.id).toBe("owner");
	expect(JSON.stringify(page)).not.toContain("owner");
});
it("isolates owner handoffs across simultaneous clients and rechecks a resumed capability", async () => {
	const approved = new Set<string>();
	const revoked = new Set<string>();
	const read = vi.fn<ObservationProjection>(async () => ({
		rows: [row],
		more: false,
	}));
	function client(subject: string) {
		return restrictMonitoring(authGranting([source], { subject }), {
			profile: "governance-observer",
			cwd: "/yard",
			camp: "prod",
			version: "v1",
			isCurrent: () => !revoked.has(subject),
		});
	}
	const server = createHoboMcpServer({
		cli: createHoboCli(),
		projections: { [source]: read },
		observationApproval: async ({ auth }) => {
			if (auth.subject === "offline") throw new Error("private challenge");
			if (auth.subject === "revoked") revoked.add(auth.subject);
			return approved.has(auth.subject) ? "approved" : "pending";
		},
	});
	const call = (subject: string, signal?: AbortSignal) =>
		server.callTool(source, {}, client(subject), {
			correlationId: "shared-request",
			signal,
		});
	approved.add("ready");
	approved.add("revoked");
	const [ready, pending, stale, offline] = await Promise.all(
		["ready", "waiting", "revoked", "offline"].map((id) => call(id)),
	);
	expect(ready?.ok).toBe(true);
	expect(pending?.code).toBe("MCP_OWNER_APPROVAL_PENDING");
	expect(stale?.code).toBe("MCP_SCOPE_DENIED");
	expect(JSON.stringify(offline)).not.toContain("private challenge");
	approved.add("waiting");
	expect((await call("waiting", AbortSignal.abort())).ok).toBe(false);
	expect((await call("waiting")).ok).toBe(true);
	expect(read.mock.calls.map(([request]) => request.subject)).toEqual([
		"ready",
		"waiting",
	]);
});
it("expires the local projection without compacting security events or skipping a page", async () => {
	const { server, auth, clock } = setup(async () => ({
		rows: [],
		more: false,
	}));
	const add = () => server.callTool("deploy", { args: ["rollback"] }, auth);
	const read = async (cursor?: string) =>
		server.callTool("governance-audit", cursor ? { args: [cursor] } : {}, auth);
	for (let i = 0; i < 250; i++) await add();
	const first = parseObservationPage((await read()).output);
	expect(first.rows?.length).toBe(25);
	expect(first.rows?.[0]?.seq).toBe(1);
	for (let i = 0; i < 25; i++) await add();
	expect(
		parseObservationPage((await read(first.cursor)).output).rows?.[0]?.seq,
	).toBe(26);
	await add();
	expect((await read(first.cursor)).code).toBe("MCP_CURSOR_INVALID");
	expect(parseObservationPage((await read()).output).rows?.[0]?.seq).toBe(27);
	clock.mockReturnValue(901000);
	expect(parseObservationPage((await read()).output).rows).toEqual([]);
	await add();
	expect(parseObservationPage((await read()).output).rows?.[0]?.seq).toBe(277);
	expect(server.getAuditEvents().length).toBeGreaterThan(277);
});
it("refuses a cursor that expires while the projection is reading", async () => {
	const { server, auth, clock } = setup(async ({ after }) => {
		if (after) clock.mockReturnValue(61000);
		return { rows: [{ ...row, seq: after + 1 }], more: !after };
	});
	const first = parseObservationPage(
		(await server.callTool(source, {}, auth)).output,
	);
	expect(
		(await server.callTool(source, { args: [first.cursor ?? ""] }, auth)).code,
	).toBe("MCP_CURSOR_INVALID");
});
it("rejects local audit cursors across independent windows with identical grant metadata", async () => {
	const { server, grant } = setup(async () => ({ rows: [], more: false }));
	const client = () =>
		restrictMonitoring(grant, {
			profile: "governance-observer",
			cwd: "/yard",
			camp: "prod",
			version: "v1",
			isCurrent: () => true,
		});
	const first = client(),
		second = client();
	for (const auth of [first, second])
		for (let i = 0; i < 26; i++)
			await server.callTool("deploy", { args: ["rollback"] }, auth);
	const page = parseObservationPage(
		(await server.callTool("governance-audit", {}, first)).output,
	);
	expect(
		(
			await server.callTool(
				"governance-audit",
				{ args: [page.cursor ?? ""] },
				second,
			)
		).code,
	).toBe("MCP_CURSOR_INVALID");
});
