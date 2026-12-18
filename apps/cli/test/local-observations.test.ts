import { create } from "@bufbuild/protobuf";
import { PromotionRecordSchema, PromotionState } from "@hobo/cd-core";
import { createHoboCli } from "@hobo/commands";
import { createHoboMcpServer } from "@hobo/mcp";
import { expect, it } from "vitest";
import { LocalDeploymentReceiptSchema } from "../src/_generated/composition_pb.js";
import {
	createLocalObservationProjections,
	type LocalObservationHost,
	localMonitoringAuth,
	monitorTargetOf,
} from "../src/local-observations.js";
import { handleMcpMessage, localOperatorAuth } from "../src/mcp-stdio.js";

const projectDir = "/work/shop";
const receipt = create(LocalDeploymentReceiptSchema, {
	leaseId: "lease-1",
	pid: 4242,
	primaryUrl: "http://127.0.0.1:4100/",
});
const promotions = [
	[PromotionState.FAILED, "2026-12-17T10:02:00Z", "p-2"],
	[PromotionState.PROMOTED, "2026-12-17T10:01:00Z", "p-1"],
	[PromotionState.ROLLING_OUT, "2026-12-17T10:03:00Z", "p-3"],
	[PromotionState.PROMOTED, "not a time", "p-4"],
] as const;

function host(overrides: Partial<LocalObservationHost> = {}) {
	return createLocalObservationProjections({
		projectDir,
		now: () => 1_800_000_000_000,
		deployment: async () => receipt,
		alive: (pid) => pid === 4242,
		promotions: async () =>
			promotions.map(([state, requestedAt, promotionId]) =>
				create(PromotionRecordSchema, {
					state,
					requestedAt,
					promotionId,
					freightId: `f-${promotionId}`,
				}),
			),
		...overrides,
	});
}

function request(after = 0, limit = 25) {
	return {
		principal: { kind: "user", id: "local-operator" },
		grantVersion: "v",
		tenant: "local",
		subject: "local-operator",
		camp: "local",
		cwd: projectDir,
		after,
		limit,
		signal: new AbortController().signal,
	};
}

it("reports the local lease's liveness, and no row without a deployment", async () => {
	const health = host()["monitoring-health"];
	expect(await health?.(request())).toEqual({
		rows: [
			expect.objectContaining({
				seq: 1,
				state: "healthy",
				metric: "health",
				observedAtMs: 1_800_000_000_000,
			}),
		],
		more: false,
	});
	const stopped = host({ alive: () => false })["monitoring-health"];
	expect((await stopped?.(request()))?.rows[0]?.state).toBe("unhealthy");
	const none = host({ deployment: async () => undefined })["monitoring-health"];
	expect(await none?.(request())).toEqual({ rows: [], more: false });
});

it("orders releases by request time, pages them and keeps only failures as incidents", async () => {
	const projections = host();
	const releases = await projections["monitoring-releases"]?.(request(0, 2));
	expect(releases?.rows.map((row) => row.state)).toEqual(["healthy", "failed"]);
	expect(releases?.more).toBe(true);
	const rest = await projections["monitoring-releases"]?.(request(2, 2));
	expect(rest).toEqual({
		rows: [expect.objectContaining({ seq: 3, state: "running" })],
		more: false,
	});
	const incidents = await projections["monitoring-incidents"]?.(request());
	expect(incidents?.rows).toEqual([
		expect.objectContaining({ state: "failed", severity: "error" }),
	]);
});

it("refuses reads for another project and surfaces an unavailable journal", async () => {
	const projections = host({
		promotions: async () => {
			throw new Error("journal locked");
		},
	});
	await expect(
		projections["monitoring-health"]?.({ ...request(), cwd: "/elsewhere" }),
	).rejects.toThrow("outside the monitored project");
	await expect(projections["monitoring-releases"]?.(request())).rejects.toThrow(
		"journal locked",
	);
	expect(() =>
		createLocalObservationProjections({ ...hostDeps(), projectDir: "shop" }),
	).toThrow("absolute");
});

function hostDeps(): LocalObservationHost {
	return {
		projectDir,
		now: Date.now,
		deployment: async () => undefined,
		alive: () => false,
		promotions: async () => [],
	};
}

it("serves only read-only monitoring tools to the monitor grant", async () => {
	const server = createHoboMcpServer({
		cli: createHoboCli(),
		projections: host(),
	});
	const auth = localMonitoringAuth(localOperatorAuth({}), {
		cwd: projectDir,
		camp: "local",
	});
	const listed = await handleMcpMessage(
		server,
		auth,
		JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
	);
	const named = (name: string) => expect.objectContaining({ name });
	expect(listed?.result).toEqual({
		tools: [
			named("deploy"),
			named("monitoring-health"),
			named("monitoring-releases"),
			named("monitoring-incidents"),
		],
	});
});

it("parses the monitor target from the server's arguments", () => {
	expect(monitorTargetOf(["node", "hobo-mcp"])).toBeUndefined();
	expect(monitorTargetOf(["--monitor", projectDir])).toEqual({
		cwd: projectDir,
		camp: "local",
	});
	expect(monitorTargetOf(["--monitor", projectDir, "--camp", "prod"])).toEqual({
		cwd: projectDir,
		camp: "prod",
	});
	expect(() => monitorTargetOf(["--monitor"])).toThrow("absolute");
	expect(() => monitorTargetOf(["--monitor", projectDir, "--camp"])).toThrow(
		"Camp",
	);
});
