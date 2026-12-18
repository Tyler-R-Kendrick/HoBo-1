import { createHoboCli } from "@hobo/commands";
import { expect, it, vi } from "vitest";
import { scheduleGovernanceObserver } from "../src/governance.js";
import { restrictMonitoring } from "../src/monitoring.js";
import { createHoboMcpServer } from "../src/server.js";
import { authGranting } from "./helpers.js";

it("routes evidenced drift, budget, access and aging decisions once while leaving healthy providers alone", async () => {
	const sources = [
		"governance-drift",
		"governance-health",
		"governance-violations",
		"governance-budget",
		"governance-approvals",
	];
	const isCurrent = vi.fn(() => true);
	const auth = restrictMonitoring(authGranting(sources), {
		profile: "governance-observer",
		cwd: "/yard",
		camp: "prod",
		isCurrent,
	});
	const row = {
		seq: 1,
		evidence: "a".repeat(64),
		observedAtMs: 1,
		state: "unhealthy",
	} as const;
	const projections = Object.fromEntries(
		sources.map((source) => [
			source,
			async () => ({
				more: false,
				rows: [
					{
						...row,
						state:
							source === "governance-approvals"
								? "pending"
								: source === "governance-health"
									? "healthy"
									: row.state,
					},
				],
			}),
		]),
	);
	const drift = vi.fn(async ({ after }: { after: number }) => ({
		rows: [{ ...row, seq: after + 1 }],
		more: after === 0,
	}));
	const server = createHoboMcpServer({
		cli: createHoboCli(),
		projections: { ...projections, "governance-drift": drift },
	});
	const proposeOnce = vi.fn(async () => {});
	const unregister = vi.fn();
	const schedule = vi.fn(
		(_tick: (signal: AbortSignal) => Promise<void>) => unregister,
	);
	const stop = scheduleGovernanceObserver({
		server,
		auth,
		owner: "platform",
		now: () => 86400001,
		schedule,
		proposeOnce,
	});
	const tick = schedule.mock.calls[0]?.[0];
	await tick?.(new AbortController().signal);
	expect(proposeOnce).toHaveBeenCalledTimes(4);
	expect(proposeOnce).toHaveBeenCalledWith(
		expect.objectContaining({
			owner: "platform",
			evidence: row.evidence,
			source: "governance-drift",
			impact: expect.any(String),
			remediation: expect.any(String),
		}),
		expect.any(AbortSignal),
	);
	expect(drift).toHaveBeenCalledTimes(2);
	isCurrent.mockReturnValue(false);
	await tick?.(new AbortController().signal);
	expect(proposeOnce).toHaveBeenCalledTimes(4);
	stop();
	expect(unregister).toHaveBeenCalledOnce();
});

function observer() {
	const isCurrent = vi.fn(() => true);
	const auth = restrictMonitoring(
		authGranting(["governance-drift", "governance-budget"]),
		{ profile: "governance-observer", cwd: "/yard", camp: "prod", isCurrent },
	);
	const clock = vi.fn(() => 1000);
	const point = {
		observedAtMs: 1000,
		state: "unhealthy",
		evidence: "a".repeat(64),
	} as const;
	const drift = vi.fn(async ({ after }: { after: number }) => ({
		more: after < 9,
		rows: [{ ...point, seq: after + 1 }],
	}));
	const budget = vi.fn(async () => ({
		more: false,
		rows: [{ ...point, seq: 1 }],
	}));
	const server = createHoboMcpServer({
		cli: createHoboCli(),
		clock,
		projections: { "governance-drift": drift, "governance-budget": budget },
	});
	const proposeOnce = vi.fn(async () => {});
	const schedule = vi.fn(
		(_tick: (signal: AbortSignal) => Promise<void>) => () => {},
	);
	const stop = scheduleGovernanceObserver({
		server,
		auth,
		owner: "on-call",
		now: clock,
		schedule,
		proposeOnce,
	});
	const tick = () => schedule.mock.calls[0][0](new AbortController().signal);
	return { tick, stop, clock, drift, budget, server, proposeOnce, isCurrent };
}
it("shares the budget across sources and resumes the unfinished scan", async () => {
	const { tick, clock, budget, drift, stop } = observer();
	await expect(tick()).rejects.toThrow("budget exhausted");
	expect(budget).toHaveBeenCalledOnce();
	expect(drift).toHaveBeenCalledTimes(9);
	clock.mockReturnValue(11000);
	await tick();
	expect(drift.mock.calls.at(-1)?.[0].after).toBe(9);
	expect(budget).toHaveBeenCalledTimes(2);
	stop();
});
it("reports expired cursors without starving other sources and restarts on the next tick", async () => {
	const { tick, clock, drift, budget, stop } = observer();
	await expect(tick()).rejects.toThrow("budget exhausted");
	clock.mockReturnValue(62000);
	await expect(tick()).rejects.toThrow("projection unavailable");
	expect(budget).toHaveBeenCalledTimes(2);
	clock.mockReturnValue(73000);
	await expect(tick()).rejects.toThrow("budget exhausted");
	expect(drift.mock.calls[9][0].after).toBe(0);
	stop();
});
it("stops after mid-stream revocation and leaves a denial in the audit stream", async () => {
	const { tick, isCurrent, drift, server, budget, proposeOnce, stop } =
		observer();
	drift.mockImplementationOnce(async () => {
		isCurrent.mockReturnValue(false);
		return { more: false, rows: [] };
	});
	await expect(tick()).rejects.toThrow("access revoked");
	expect(server.getAuditEvents().at(-1)?.data.effect).toBe("deny");
	expect(budget).not.toHaveBeenCalled();
	expect(proposeOnce).not.toHaveBeenCalled();
	stop();
});
