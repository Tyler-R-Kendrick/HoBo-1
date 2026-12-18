import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResourceDefinition } from "@hobo/control-plane";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { expect, it } from "vitest";
import pact from "../contracts/pacts/sdk-station-retry.pact.json";
import { policyPack } from "../src/policy.js";
import { resourceCommands } from "../src/resource-commands.js";
import { stationCondition, stationRetryHost } from "../src/station-retry.js";

const recorded = pact.messages[0]?.contents;
if (!recorded) throw Error("Missing station recording");
const { before, after, route, planHash, decisions } = recorded;
const scope = { tenant: "north", project: "demo", environment: "local" };
const deploymentId = "north:demo:local";
const generation = "retry";
const current = before.attempt;
const actor = { kind: "user", id: "owner" } as const;

it("exhausts the station publication, probe, route and cleanup state space", () => {
	let cases = 0;
	const states = ["unstarted", "probed", "pending", "removed"];
	for (const first of states)
		for (const second of states)
			for (const publicationRecorded of [true, false])
				for (const cleanupRecorded of [true, false])
					for (const active of [current, "other", null])
						for (const condition of [
							"healthy",
							"health-failed",
							"unknown",
						] as const) {
							const progress = {
								...before,
								resources: [
									{ id: "a", state: first },
									{ id: "b", state: second },
								],
								publicationRecorded,
								cleanupRecorded,
							};
							const result = stationCondition(
								progress,
								current,
								active,
								null,
								condition,
							);
							const fresh =
								!cleanupRecorded && first !== "removed" && second !== "removed";
							if (
								fresh &&
								publicationRecorded &&
								active === current &&
								first === "probed" &&
								second === "probed" &&
								condition === "healthy"
							)
								expect(result).toBe("healthy");
							else if (
								fresh &&
								!publicationRecorded &&
								active === null &&
								(first === "pending" || second === "pending") &&
								condition === "health-failed"
							)
								expect(result).toBe("health-failed");
							else expect(result).toBe("unknown");
							cases++;
						}
	expect(cases).toBe(576);
});

async function fixture() {
	const dataDir = await mkdtemp(join(tmpdir(), "station-retry-"));
	const store = createRuntimeLocalEventStore({ dataDir });
	const access = {
		actor,
		store,
		scope: { ...scope, resource: deploymentId },
		tenant: scope.tenant,
		ownerId: actor.id,
		now: () => new Date(1000).toISOString(),
		policyPack: policyPack("retry", {}, []),
	};
	const rights = { inspect: true, apply: true };
	const env = {
		active: false,
		cost: "0",
		writes: 0,
		superseded: false,
		probe: true,
		advance: false,
	};
	const registry = {
		catalogHash: "sha256:local",
		definitions: () =>
			decisions.map(
				({ port }): ResourceDefinition => ({
					port,
					id: `yard-${port}`,
					providerId: "self",
					priority: 1,
					specificity: 1,
					regions: ["eu"],
					features: [],
					cost: {
						marginalPrice: env.cost,
						sku: "local",
						unit: "hour",
						pricingStatus: "verified-zero",
					},
					satisfies: () => ({ kind: "full" }),
				}),
			),
	};
	const authority = { scope, registry };
	const review = { deploymentId, planHash, decisions };
	const controller = {
		store,
		actor,
		authorize: async (
			_review: typeof review,
			action: string,
			id: string,
			_expected: string | null,
		) =>
			id === current &&
			(action === "inspect"
				? rights.inspect
				: action === "apply" && rights.apply),
	};
	const release = {
		planCompose: () => review,
		readReleaseProgress: async (c: typeof controller) => {
			if (!(await c.authorize(review, "inspect", current, null)))
				throw Error("denied");
			return env.active
				? after
				: env.advance
					? { ...before, sequence: before.sequence + 1 }
					: before;
		},
		reconcileRelease: async (
			c: typeof controller,
			_source: string,
			_authority: typeof authority,
			approval: {
				planHash: string;
				generation: string;
				expectedPublication: string | null;
			},
			action: "apply",
		) => {
			expect(approval).toEqual({
				planHash,
				generation,
				expectedPublication: null,
			});
			if (
				!(await c.authorize(
					review,
					action,
					current,
					approval.expectedPublication,
				))
			)
				throw Error("denied");
			env.active = true;
			env.writes++;
			return "published";
		},
	};
	const options = {
		authority,
		release,
		controller,
		source: "{}",
		generation,
		previous: null,
		port: 8080,
		station: {
			route: (port: number) =>
				port !== 8080
					? null
					: env.superseded
						? { ...route, attempt: "other" }
						: env.active
							? route
							: null,
		},
		probe: async () => ({
			revision: generation,
			condition:
				env.active && env.probe
					? ("healthy" as const)
					: ("health-failed" as const),
			observedAtMs: env.active ? 1000 : 950,
			rollbackRef: "unpublished",
			evidenceRef: env.active ? "probe-2" : "probe-1",
		}),
	};
	const host = stationRetryHost(access, options);
	return {
		access,
		options,
		env,
		rights,
		host,
		commands: resourceCommands(host),
		async close() {
			store.close();
			await rm(dataDir, { recursive: true, force: true });
		},
	};
}

it.each(["publish", "pricing", "changed", "superseded", "policy", "probe"])(
	"replays the recorded station contract with %s",
	async (trace) => {
		const f = await fixture();
		try {
			expect(() =>
				stationRetryHost(
					{ ...f.access, scope: { ...f.access.scope, project: "other" } },
					f.options,
				),
			).toThrow();
			const diagnosis = await f.commands({ intent: "diagnose" });
			expect(diagnosis).toMatchObject({
				status: "diagnosed",
				remedy: { action: "retry" },
			});
			const proposal = await f.commands({
				intent: "propose",
				request: {
					action: "retry",
					target: generation,
					budgetMicros: 0,
					expiresAtMs: 2000,
				},
			});
			if (proposal.status !== "proposed") throw Error("missing proposal");
			const { approval, operationId } = proposal;
			expect(await f.commands({ intent: "approve", approval })).toMatchObject({
				status: "approved",
			});
			const driver = f.host.effects.retry;
			if (!driver) throw Error("retry absent");
			await expect(driver.execute(approval.plan)).rejects.toThrow();
			expect(f.env.writes).toBe(0);
			if (trace === "pricing") f.env.cost = "0.01";
			if (trace === "changed") f.env.advance = true;
			if (trace === "superseded") f.env.superseded = true;
			if (trace === "policy") f.rights.apply = false;
			if (trace === "probe") f.env.probe = false;
			const execute = { intent: "execute", operationId };
			const first = await f.commands(execute);
			expect(first.status).toBe(
				trace === "publish"
					? "recovered"
					: trace === "probe" || trace === "policy"
						? "failed"
						: "denied",
			);
			expect((await f.commands(execute)).status).toBe(first.status);
			expect(f.env.writes).toBe(
				trace === "publish" || trace === "probe" ? 1 : 0,
			);
		} finally {
			await f.close();
		}
	},
);
