import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobWindow } from "@hobo/ci-agent-core";
import { expect, it, vi } from "vitest";
import { engineeringOperationPorts } from "../src/engineering.js";
import {
	createImprovementPorts,
	type Improvement,
	type ImprovementHost,
	improvementProposal,
	openIssueLedger,
	verifyImprovementClosure,
} from "../src/improvement.js";
import { publisher } from "./support/publisher.js";

const scope = {
	installation: 1,
	botId: 2,
	appId: 3,
	repository: "example/demo",
	revision: "a".repeat(40),
	policy: "v1",
	visibility: "private",
	workflow: "secret-workflow.yaml",
	job: "sensitive-job",
	problem: "runtime",
	healthSignal: "H1",
} as const;
function batch(startMs: number, durationMs: number): JobWindow {
	return {
		startMs,
		endMs: startMs + 100,
		samples: Array.from({ length: 20 }, (_, i) => ({
			runId: startMs + i + 1,
			attempt: 1,
			startedMs: startMs + i,
			runner: "private-runner",
			route: "internal-network",
			available: true,
			fallback: false,
			cache: "warm",
			conclusion: "success",
			queueMs: 5,
			durationMs,
			costMicros: null,
		})),
	};
}
const lease = {
	operationDigest: "d".repeat(64),
	proposalDigest: "e".repeat(64),
	leaseUntil: 100,
};
function proposal(
	duration = 35,
	prior?: { priorNumber: number; priorDigest: string },
) {
	const result = improvementProposal(
		{ ...scope, ...prior },
		batch(0, 10),
		batch(100, duration),
	);
	if (result?.status !== "proposed") throw new Error("expected proposal");
	return result;
}
function fixture(
	p: Improvement,
	claimMutation: (key: string) => boolean = () => true,
) {
	const issued = {
		number: 444,
		title: p.title,
		body: p.body,
		user: { id: 2, type: "Bot" },
		state: "open",
		locked: false,
	};
	const current = vi.fn<ImprovementHost["current"]>().mockResolvedValue({
		...p,
		mode: "suggest",
		allowIssues: true,
		visible: true,
		optedOut: false,
	});
	const send = vi
		.fn<typeof fetch>()
		.mockImplementation(async (_url, init) =>
			Response.json(init?.method === "GET" ? [] : issued),
		);
	const reserveWindow = vi.fn(async () => true);
	const host = {
		claimMutation,
		current,
		nowMs: () => 1,
		reserveWindow,
		readToken: async () => "read",
		writeToken: async () => "write",
		fetch: send,
	};
	const ports = createImprovementPorts(host, p);
	const input = {
		task: {
			tenant: "1",
			policy: p.policy,
			target: p.target,
			revision: p.revision,
		},
		proposal: {
			action: p.action,
			intentDigest: p.intentDigest,
			expiresAt: 100,
		},
		decision: { decision: "approve", expiresAt: 100 },
	};
	return { host, current, send, reserveWindow, issued, ports, input };
}

it("keeps the fingerprint stable across measurement windows and omits private inputs", () => {
	const { issue } = proposal();
	const next = proposal(45).issue;
	expect(issue.target).toBe(next.target);
	expect(issue.intentDigest).not.toBe(next.intentDigest);
	expect(issue.body).not.toMatch(
		/private-runner|internal-network|sensitive-job|secret-workflow/,
	);
	expect(issue.body).toContain("https://github.com/example/demo/actions/runs/");
	expect(
		improvementProposal(scope, batch(0, 50), batch(100, 10)),
	).toMatchObject({ status: "verify-closure", target: issue.target });
	expect(
		improvementProposal(scope, batch(0, 10), batch(100, 10)),
	).toBeUndefined();
});
it("blocks observation, exhausted quotas and rate limits before mutation", async () => {
	const { ports, input, current, send, reserveWindow } = fixture(
		proposal().issue,
	);
	current.mockResolvedValueOnce({
		...scope,
		mode: "observe",
		allowIssues: true,
		visible: true,
		optedOut: false,
	});
	await expect(ports.dispatch(input, lease)).rejects.toThrow("denied");
	reserveWindow.mockResolvedValueOnce(false);
	await expect(ports.dispatch(input, lease)).rejects.toThrow("exhausted");
	send.mockResolvedValueOnce(new Response(null, { status: 429 }));
	await expect(ports.dispatch(input, lease)).rejects.toThrow("429");
	expect(send.mock.calls.every(([, op]) => op?.method === "GET")).toBe(true);
});
it("reconciles lost creates and respects manually closed and deterministic health issues", async () => {
	const { ports, input, send, issued } = fixture(proposal().issue);
	send
		.mockResolvedValueOnce(Response.json([]))
		.mockRejectedValueOnce(new Error("lost"))
		.mockResolvedValueOnce(Response.json([issued]))
		.mockResolvedValueOnce(Response.json([{ ...issued, state: "closed" }]))
		.mockResolvedValueOnce(
			Response.json([{ ...issued, title: "[ci-health] H1: owned" }]),
		);
	await expect(ports.dispatch(input, lease)).rejects.toThrow("lost");
	const receipt = await ports.lookup(input, lease);
	expect(receipt).toMatchObject({ operationDigest: lease.operationDigest });
	expect(await ports.dispatch(input, lease)).toEqual(receipt);
	await expect(ports.dispatch(input, lease)).rejects.toThrow("deterministic");
	expect(
		send.mock.calls.filter(([, op]) => op?.method === "POST"),
	).toHaveLength(1);
});
it("updates the approved issue only when its last acknowledged body still matches", async () => {
	const original = proposal();
	const next = proposal(55, {
		priorNumber: 444,
		priorDigest: original.bodyDigest,
	});
	const { ports, input, send, issued } = fixture(next.issue);
	const old = { ...issued, body: original.issue.body };
	for (const row of [
		{ ...old, state: "closed" },
		{ ...old, body: `${old.body} owner edit` },
	]) {
		send.mockResolvedValueOnce(Response.json([row]));
		await expect(ports.dispatch(input, lease)).rejects.toThrow("owner review");
	}
	send.mockResolvedValueOnce(Response.json([old]));
	await ports.dispatch(input, lease);
	expect(send).toHaveBeenLastCalledWith(
		"https://api.github.com/repos/example/demo/issues/444",
		expect.objectContaining({ method: "PATCH" }),
	);
});

it("fences competing issue creates across connections and restarts even when the listing is stale", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hobo-issue-"));
	const path = join(dir, "ledger.sqlite");
	const left = openIssueLedger(path);
	const right = openIssueLedger(path);
	try {
		const a = fixture(proposal().issue, left.claimMutation);
		const b = fixture(proposal(45).issue, right.claimMutation);
		const outcomes = await Promise.allSettled([
			a.ports.dispatch(a.input, lease),
			b.ports.dispatch(b.input, { ...lease, operationDigest: "c".repeat(64) }),
		]);
		expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
		expect(
			[...a.send.mock.calls, ...b.send.mock.calls].filter(
				([, init]) => init?.method === "POST",
			),
		).toHaveLength(1);
	} finally {
		left.close();
		right.close();
	}
	const reopened = openIssueLedger(path);
	try {
		const c = fixture(proposal().issue, reopened.claimMutation);
		await expect(c.ports.dispatch(c.input, lease)).rejects.toThrow(
			"reconciliation",
		);
	} finally {
		reopened.close();
		rmSync(dir, { force: true, recursive: true });
	}
});

it("requires an unchanged open thread and a clean post-fix window against the acknowledged baseline before recommending closure", async () => {
	const { issue, bodyDigest } = proposal();
	const { host, current, send, issued } = fixture(issue);
	const next = {
		...scope,
		priorNumber: 444,
		priorDigest: bodyDigest,
		revision: "c".repeat(40),
	};
	current.mockResolvedValue({
		...next,
		mode: "suggest",
		allowIssues: true,
		visible: true,
		optedOut: false,
	});
	const verify = (before = batch(0, 10), after = batch(300, 5)) =>
		verifyImprovementClosure(
			{ ...host, nowMs: () => 400 },
			issue,
			next,
			before,
			after,
			250,
		);
	expect(await verify(batch(0, 90))).toBeUndefined();
	expect(await verify(batch(0, 10), batch(100, 5))).toBeUndefined();
	const retry = batch(300, 5);
	expect(
		await verify(batch(0, 10), {
			...retry,
			samples: retry.samples.map((s) => ({ ...s, attempt: 2 })),
		}),
	).toBeUndefined();
	expect(send).not.toHaveBeenCalled();
	for (const change of [
		{ locked: true },
		{ state: "closed" },
		{ body: `${issue.body} edit` },
	]) {
		send.mockResolvedValueOnce(Response.json([{ ...issued, ...change }]));
		expect(await verify()).toBeUndefined();
	}
	send.mockResolvedValueOnce(Response.json([issued]));
	expect(await verify()).toMatchObject({
		number: 444,
		baselineP95: 10,
		currentP95: 5,
		revision: next.revision,
	});
	expect(send.mock.calls.every(([, init]) => init?.method === "GET")).toBe(
		true,
	);
});

it("rejects a matching bot and marker attributed to another GitHub App", async () => {
	const { ports, input, send, issued } = fixture(proposal().issue);
	const foreign = {
		...issued,
		performed_via_github_app: { id: scope.appId + 1 },
	};
	send.mockResolvedValueOnce(Response.json([foreign]));
	await expect(ports.lookup(input, lease)).rejects.toThrow("ambiguous");
	send.mockResolvedValueOnce(Response.json([foreign]));
	await expect(ports.dispatch(input, lease)).rejects.toThrow("ambiguous");
	expect(send.mock.calls.every(([, init]) => init?.method === "GET")).toBe(
		true,
	);
	send
		.mockResolvedValueOnce(Response.json([]))
		.mockResolvedValueOnce(Response.json(foreign));
	await expect(ports.dispatch(input, lease)).rejects.toThrow("unverified");
	send.mockResolvedValueOnce(
		Response.json([
			{ ...issued, performed_via_github_app: { id: scope.appId } },
		]),
	);
	expect(await ports.lookup(input, lease)).toMatchObject({
		operationDigest: lease.operationDigest,
	});
});
it("withholds issue creation on oversized or incomplete history and revoked access", async () => {
	const { ports, input, send, issued, current } = fixture(proposal().issue);
	const unrelated = { ...issued, title: "unrelated", body: null };
	send.mockResolvedValueOnce(Response.json(Array(101).fill(unrelated)));
	await expect(ports.dispatch(input, lease)).rejects.toThrow();
	send.mockImplementation(async () =>
		Response.json(Array(100).fill(unrelated)),
	);
	await expect(ports.dispatch(input, lease)).rejects.toThrow("incomplete");
	send.mockResolvedValueOnce(Response.json([]));
	const allowed = await current(proposal().issue);
	current
		.mockResolvedValueOnce(allowed)
		.mockResolvedValueOnce({ ...allowed, allowIssues: false });
	await expect(ports.dispatch(input, lease)).rejects.toThrow("denied");
	expect(send.mock.calls.every(([, init]) => init?.method === "GET")).toBe(
		true,
	);
});

it("maps a publisher issue reservation without accepting review authority", async () => {
	const { issue } = proposal();
	const { host, send } = fixture(issue);
	const ports = engineeringOperationPorts(issue, { improvement: host });
	expect(ports.action).toBe("publish-issue");
	const wrong = publisher(issue, "publish-review");
	await expect(
		ports.dispatch(wrong.input, wrong.reservation),
	).rejects.toThrow();
	expect(send).not.toHaveBeenCalled();
	const { input, reservation } = publisher(issue, "publish-issue");
	expect(await ports.dispatch(input, reservation)).toMatchObject({
		operationDigest: reservation.operationDigest,
	});
	expect(
		send.mock.calls.filter(([, init]) => init?.method === "POST"),
	).toHaveLength(1);
});
