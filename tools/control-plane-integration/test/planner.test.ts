import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fromBinary, fromJsonString, toBinary } from "@bufbuild/protobuf";
import { type HoboManifest, parseManifest } from "@hobo/bindles";
import {
	createCloudflareProvider,
	realizeResourcePlans,
} from "@hobo/cloud-cloudflare";
import {
	canonicalPlanJson,
	createRegistryFromProviders,
	type DeploymentPlan,
	deploymentPlanned,
	hashDeploymentPlan,
	matchDecided,
	plan,
} from "@hobo/control-plane";
import { type JsonValue, parseJsonValue } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import { MatchDecidedSchema } from "../../../packages/internal/core/control-plane/src/_generated/cloud_pb.js";

const HELLO_BINDLE_PLAN_HASH =
	"sha256:d2af77a231c89e6300f6895e0b1ea2a18f1119d63cc493e9b133870d72d35557";

function fixture(name: string): JsonValue {
	return parseJsonValue(
		readFileSync(
			fileURLToPath(
				new URL(
					`../../../packages/internal/core/control-plane/test/fixtures/${name}`,
					import.meta.url,
				),
			),
			"utf8",
		),
	);
}

function helloBindle(): HoboManifest {
	return parseManifest(fixture("hello-bindle.manifest.json"));
}

function registry() {
	return createRegistryFromProviders([createCloudflareProvider()]);
}

describe("Planner: hello-bindle golden DeploymentPlan DAG", () => {
	it("refuses cyclic dependencies instead of inventing a provisioning order", () => {
		const manifest = parseManifest({
			schema: "hobo.manifest/v1",
			componentHost: { kind: "wasmtime", version: "1.0.0" },
			resources: {
				one: {
					type: "component.v1",
					image: "oci://example/one",
					runtime: "wasm",
					exports: ["wasi:http/incoming-handler"],
					bind: ["two"],
				},
				two: {
					type: "component.v1",
					image: "oci://example/two",
					runtime: "wasm",
					exports: ["wasi:http/incoming-handler"],
					bind: ["one"],
				},
			},
		});
		const result = plan(manifest, { deploymentId: "cycle" }, registry());
		expect(result.ok).toBe(false);
		if (!result.ok)
			expect(result.remediations[0]?.code).toBe("dependency.cycle");
	});
	it("produces the byte-stable golden plan with the recorded content hash", () => {
		const result = plan(
			helloBindle(),
			{ deploymentId: "hello-bindle-001" },
			registry(),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;

		const golden = fixture("golden-plan.json") as DeploymentPlan;
		expect(JSON.parse(canonicalPlanJson(result.plan))).toEqual(
			JSON.parse(canonicalPlanJson(golden)),
		);
		expect(result.planHash).toBe(HELLO_BINDLE_PLAN_HASH);
		expect(hashDeploymentPlan(golden)).toBe(HELLO_BINDLE_PLAN_HASH);
	});

	it("is deterministic: two independent runs are byte-identical", () => {
		const a = plan(helloBindle(), { deploymentId: "x" }, registry());
		const b = plan(helloBindle(), { deploymentId: "y" }, registry());
		expect(a.ok && b.ok).toBe(true);
		if (!a.ok || !b.ok) return;
		expect(canonicalPlanJson(a.plan)).toBe(canonicalPlanJson(b.plan));
		expect(a.planHash).toBe(b.planHash);
	});

	it("records a match.Decided decision per resource with catalog provenance", () => {
		const reg = registry();
		const result = plan(helloBindle(), { deploymentId: "hb-1" }, reg);
		if (!result.ok) throw new Error("expected plan to succeed");

		expect(result.decisions.map((d) => d.resource).sort()).toEqual([
			"assets",
			"service",
			"sessions",
		]);
		for (const decision of result.decisions) {
			expect(decision.providerId).toBe("@hobo/cloud-cloudflare");
			expect(decision.deploymentId).toBe("hb-1");
			expect(decision).not.toHaveProperty("catalogHash");
			expect(decision).not.toHaveProperty("rejected");
			expect(decision.winner).toBe(`@hobo/cloud-cloudflare.${decision.port}`);
			expect(decision.ranking[0]?.providerId).toBe("@hobo/cloud-cloudflare");
			for (const rejectedCandidate of decision.rejectedCandidates) {
				expect(rejectedCandidate.reason.length).toBeGreaterThan(0);
			}
			expect(decision.tie === true || decision.tie === false).toBe(true);
			expect(decision.catalogContentHash).toBe(reg.catalogHash);
		}
	});

	it("enforces the same decision evidence at the protobuf and CUE boundaries", () => {
		const provider = createCloudflareProvider();
		const competing = createRegistryFromProviders([
			provider,
			{ ...provider, id: "second-provider" },
		]);
		const result = plan(helloBindle(), { deploymentId: "hb-1" }, competing);
		if (!result.ok || !result.decisions[0])
			throw new Error("expected a decision");
		expect(result.decisions[0].rejectedCandidates).toEqual([
			{
				definitionId: `second-provider:${result.decisions[0].port}`,
				reason: expect.any(String),
			},
		]);
		const event = JSON.stringify(result.decisions[0]);
		const wire = fromJsonString(MatchDecidedSchema, event);
		const decoded = fromBinary(
			MatchDecidedSchema,
			toBinary(MatchDecidedSchema, wire),
		);
		expect(decoded.catalogContentHash).toBe(
			result.decisions[0].catalogContentHash,
		);
		expect(
			decoded.rejectedCandidates.map(({ definitionId, reason }) => ({
				definitionId,
				reason,
			})),
		).toEqual(result.decisions[0].rejectedCandidates);
		const wireEvent = matchDecided(decoded);
		expect(wireEvent.data).toMatchObject({
			catalogContentHash: decoded.catalogContentHash,
		});
		expect(JSON.stringify(wireEvent.data)).not.toContain("$typeName");
		for (const wireTag of [7, 11]) {
			const current = toBinary(MatchDecidedSchema, wire);
			const extra = new Uint8Array([...current, (wireTag << 3) | 2, 1, 97]);
			const withUnknown = fromBinary(MatchDecidedSchema, extra);
			expect(() => matchDecided(withUnknown)).toThrow();
		}

		const cue = process.env.HOBO_CUE_BIN ?? "cue";
		const vet = (input: string) => {
			const dir = mkdtempSync(join(tmpdir(), "hobo-match-schema-"));
			try {
				const fact = join(dir, "decision.json");
				writeFileSync(fact, input);
				const result = spawnSync(
					cue,
					[
						"vet",
						"-d",
						"#MatchDecided",
						fileURLToPath(
							new URL(
								"../../../packages/internal/core/control-plane/data-models/cloud.cue",
								import.meta.url,
							),
						),
						fact,
					],
					{ encoding: "utf8" },
				);
				if (result.error) throw result.error;
				return result;
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		};
		expect(() =>
			deploymentPlanned({
				deploymentId: "invalid-objective",
				planHash: result.planHash,
				plan: { ...result.plan, objective: "cost" },
			}),
		).toThrow(/objective/);
		const unsupportedObjective = JSON.stringify({
			...result.decisions[0],
			objective: "cost",
		});
		const unsupportedRecord = fromJsonString(
			MatchDecidedSchema,
			unsupportedObjective,
		);
		expect(() => matchDecided(unsupportedRecord)).toThrow(/objective/);
		expect(vet(unsupportedObjective).status).toBe(1);
		const accepted = vet(event);
		expect(accepted.status, accepted.stderr).toBe(0);
		for (const fields of [
			{ rejected: ["unknown"] },
			{ catalogHash: "wrong" },
		]) {
			const unsupported = { ...result.decisions[0], ...fields };
			expect.soft(() => matchDecided(unsupported)).toThrow();
			const invalid = JSON.stringify(unsupported);
			expect.soft(() => fromJsonString(MatchDecidedSchema, invalid)).toThrow();
			expect(vet(invalid).status).toBe(1);
		}
	});

	it("realizes the golden plan into a previewable Cloudflare Pulumi program", () => {
		const result = plan(helloBindle(), { deploymentId: "hb-1" }, registry());
		if (!result.ok) throw new Error("expected plan to succeed");
		const { iac } = realizeResourcePlans(result.plan.resources, {
			deploymentId: "hb-1",
		});
		expect(iac.resources.map((r) => r.name).sort()).toEqual([
			"assets",
			"service",
			"sessions",
		]);
		expect(iac.resources.map((r) => r.type).sort()).toEqual([
			"cloudflare:kv-namespace",
			"cloudflare:r2-bucket",
			"cloudflare:workers-script",
		]);
	});
});

describe("Planner: unsatisfiable resource -> deployment.PlanRejected", () => {
	it("rejects with a machine-readable, remediation-bearing reason", () => {
		const manifest = parseManifest(fixture("unsatisfiable.manifest.json"));
		const result = plan(manifest, { deploymentId: "reject-1" }, registry());

		expect(result.ok).toBe(false);
		if (result.ok) return;

		expect(result.deploymentId).toBe("reject-1");
		expect(result.remediations).toHaveLength(1);
		const remediation = result.remediations[0];
		expect(remediation.resource).toBe("ledger");
		expect(remediation.code).toBe("capability.port-unavailable");
		expect(remediation.requiredPort).toBe("database");
		expect(remediation.suggestedProvider).toBeUndefined();
		expect(remediation.remediation).toContain("register a provider");
	});
});
