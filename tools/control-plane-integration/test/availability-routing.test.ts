import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalManifestHash, parseManifest } from "@hobo/bindles";
import {
	deploy,
	deploymentStreamId,
	matchResource,
	type PlannerRegistry,
	type ResourceDefinition,
	type ResourceIntent,
} from "@hobo/control-plane";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { describe, expect, it } from "vitest";
import { contract } from "../src/contract.js";

function postgres(
	providerId: string,
	marginalPrice: string,
): ResourceDefinition {
	return {
		id: `${providerId}:sql`,
		providerId,
		port: "sql",
		features: [],
		regions: ["us-east-1"],
		specificity: 10,
		priority: 0,
		cost: { sku: "sql-standard", unit: "gb", marginalPrice },
		satisfies: (req) =>
			req.port === "sql" ? { kind: "full" } : { kind: "none" },
	};
}

const registry: PlannerRegistry = {
	catalogHash: "sha256:availability-test",
	definitions: () => [
		postgres("neon", "0.001"),
		postgres("supabase", "0.002"),
		postgres("prisma", "0.003"),
	],
	providers: () => ["neon", "supabase", "prisma"],
};

const intent: ResourceIntent = {
	name: "db",
	port: "sql",
	require: [],
	prefer: [],
	negotiation: "require",
	deps: [],
	objective: "min-cost",
};

describe("availability-aware matching", () => {
	it("does not replay an older completed plan for a newer pending generation", async () => {
		const directory = mkdtempSync(join(tmpdir(), "hobo-gateway-generation-"));
		const store = createRuntimeLocalEventStore({
			dataDir: directory,
			clock: createManualClock(),
		});
		try {
			const bindle = parseManifest({
				schema: "hobo.manifest/v1",
				componentHost: { kind: "wasmtime", version: "1.0.0" },
				resources: { db: { type: "data.v1", port: "sql" } },
			});
			const deps = { store, actorHost: createInMemoryActorHost(), registry };
			const actor = { kind: "user", id: "operator-1" } as const;
			const context = { tenant: "tenant-a", actor };
			const first = await deploy(
				deps,
				{ deploymentId: "generation", bindle },
				context,
			);
			expect(first.status).toBe("planned");
			const config = { region: "us-east-1" };
			const streamId = deploymentStreamId("generation");
			const lease = deps.actorHost.acquire(streamId, {
				holderId: "pending-test",
			});
			try {
				await store.append(
					streamId,
					[
						{
							type: "deployment.Requested",
							data: {
								deploymentId: "generation",
								bindleHash: canonicalManifestHash(bindle),
								tenant: "tenant-a",
								config,
							},
						},
					],
					{
						expectedSeq: first.seq,
						tenant: "tenant-a",
						actor,
						fenceToken: lease.fenceToken,
					},
				);
			} finally {
				lease.release();
			}
			await expect(
				deploy(deps, { deploymentId: "generation", bindle, config }, context),
			).rejects.toThrow(/pending/);
		} finally {
			store.close();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("chooses the cheapest provider when all are up", () => {
		const outcome = matchResource(intent, registry);
		expect(outcome.ok && outcome.decision.providerId).toBe("neon");
	});

	it("routes to the next cheapest when Neon is unavailable", () => {
		const outcome = matchResource(
			intent,
			registry,
			undefined,
			undefined,
			new Set(contract.request.unavailable),
		);
		expect(outcome.ok && outcome.decision.providerId).toBe(
			contract.response.body.providerId,
		);
		expect(outcome.ok && outcome.decision.rejectedCandidates).toContainEqual({
			definitionId: "neon:sql",
			reason: "provider-unavailable",
		});
	});

	it("keeps routing as more providers go down", () => {
		const outcome = matchResource(
			intent,
			registry,
			undefined,
			undefined,
			new Set(["neon", "supabase"]),
		);
		expect(outcome.ok && outcome.decision.providerId).toBe("prisma");
	});

	it("says every satisfying provider is down only when none is left", () => {
		const outcome = matchResource(
			intent,
			registry,
			undefined,
			undefined,
			new Set(["neon", "supabase", "prisma"]),
		);
		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.remediation.code).toBe("placement.providers-unavailable");
		expect(outcome.remediation.remediation).toMatch(/neon, prisma, supabase/);
	});
});
