import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindle } from "@hobo/bindles";
import { LOCAL_HOST_PROVIDER_ID } from "@hobo-labs/engine/matching/broker";
import { afterEach, expect, it, vi } from "vitest";
import { initBareMetalYard } from "../src/bare-metal-yard.js";
import {
	resolveBindlePlacement,
	resolveEmbeddedBindlePlacement,
} from "../src/broker-runtime.js";
import { embeddedExecutionYard } from "../src/embedded-execution-yard.js";
import * as containers from "../src/local-containers.js";

const homes: string[] = [];
const workloadDigest = `sha256:${"1".repeat(64)}` as const;
const approval = { digest: `sha256:${"2".repeat(64)}` } as const;
const image = `sha256:${"3".repeat(64)}`;
const definition = bindle("private-app", (b) => {
	const db = b.container({ image });
	const web = b
		.container({ image, endpoints: { http: { port: 8080, external: true } } })
		.withReference(db);
	return { db, web };
});

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(
		homes.splice(0).map((home) => rm(home, { recursive: true, force: true })),
	);
});

async function fixture() {
	const hoboHome = await mkdtemp(join(tmpdir(), "hobo-containers-"));
	homes.push(hoboHome);
	initBareMetalYard({ hoboHome, componentHost: "local" });
	return {
		definition,
		hoboHome,
		projectDir: join(hoboHome, "application"),
		workloadDigest,
	};
}

it("binds a separate local OCI proof to the approved plan and snapshot", async () => {
	const options = await fixture();
	const approve = vi
		.spyOn(containers, "approvedLocalContainers")
		.mockResolvedValue(approval);
	const result = await resolveEmbeddedBindlePlacement(options);
	expect(result.outcome, result.message).toBe("resolved");
	expect(result.componentHost).toBe("oci");
	expect(result.providerId).toBe(LOCAL_HOST_PROVIDER_ID);
	expect(result.workloadDigest).toBe(workloadDigest);
	expect(result.localContainerDigest).toBe(approval.digest);
	expect(result.requiredRuntimes).toEqual(["oci"]);
	expect(result.resolution.receipt?.placements).toHaveLength(2);
	expect(result.yardPlacement?.localHostingProof).toMatchObject({
		effect: "allow",
		obligationsSatisfied: true,
		liabilityBoundMicros: 0,
		evidenceRef: `embedded-local-containers:${approval.digest}`,
	});
	expect(approve).toHaveBeenCalledWith(options);
	const ordinary = await resolveEmbeddedBindlePlacement({
		...options,
		definition: bindle("web", (b) => ({ web: b.web() })),
	});
	expect(ordinary.outcome).toBe("resolved");
	expect(ordinary.localContainerDigest).toBeUndefined();
	expect(ordinary.yardPlacement?.localHostingProof?.policyHash).not.toBe(
		result.yardPlacement?.localHostingProof?.policyHash,
	);
});

it("never substitutes OCI approval for explicit placement or incomplete local inputs", async () => {
	const options = await fixture();
	const approve = vi
		.spyOn(containers, "approvedLocalContainers")
		.mockResolvedValue(approval);
	const { projectDir, workloadDigest: digest, ...rest } = options;
	const explicit = await resolveBindlePlacement({
		...options,
		yard: embeddedExecutionYard("local", "local"),
	});
	expect(explicit.outcome).toBe("rejected");
	for (const request of [
		{ ...rest, projectDir },
		{ ...rest, workloadDigest: digest },
		{
			...options,
			definition: bindle("mixed", (b) => ({
				api: b.api(),
				db: b.container({ image }),
			})),
		},
		{
			...options,
			definition: bindle("mixed", { runtimes: ["wasm"] }, (b) => ({
				db: b.container({ image }),
			})),
		},
		{
			...options,
			definition: bindle("declared", { runtimes: ["oci"] }, (b) => ({
				api: b.api(),
			})),
		},
	]) {
		const result = await resolveEmbeddedBindlePlacement(request);
		expect(result.outcome).toBe("rejected");
	}
	expect(approve).not.toHaveBeenCalled();
});

it("refuses every missing or changed authorization at entry, approval and handoff", async () => {
	const options = await fixture();
	const approve = vi.spyOn(containers, "approvedLocalContainers");
	for (const at of [1, 2, 3]) {
		for (const invalid of [undefined, { digest: workloadDigest }]) {
			if (at === 1 && invalid) continue;
			let calls = 0;
			approve.mockImplementation(async () =>
				++calls === at ? invalid : approval,
			);
			const result = await resolveEmbeddedBindlePlacement(options);
			expect(calls).toBeGreaterThanOrEqual(at);
			expect(result.outcome).toBe("rejected");
			expect(result.localContainerDigest).toBeUndefined();
			expect(result.yardPlacement).toBeUndefined();
		}
	}
});

it("refuses a changed Bindle graph even if an owner approval digest remains unchanged", async () => {
	const options = await fixture();
	const approve = vi.spyOn(containers, "approvedLocalContainers");
	for (const phase of [2, 3]) {
		let checks = 0;
		const mutable = { ...definition };
		approve.mockImplementation(async () => {
			if (++checks === phase) mutable.name = "replaced";
			return approval;
		});
		const result = await resolveEmbeddedBindlePlacement({
			...options,
			definition: mutable,
		});
		expect(checks).toBeGreaterThanOrEqual(phase);
		expect(result.outcome).toBe("rejected");
	}
});

it("captures the source binding before awaiting the owner policy", async () => {
	const options = await fixture();
	vi.spyOn(containers, "approvedLocalContainers").mockImplementation(
		async () => {
			Object.assign(options, {
				workloadDigest: approval.digest,
				definition: bindle("other", (b) => ({ db: b.container({ image }) })),
			});
			return approval;
		},
	);
	const result = await resolveEmbeddedBindlePlacement(options);
	expect(result.outcome).toBe("resolved");
	expect(result.workloadDigest).toBe(workloadDigest);
	expect(result.resolution.receipt?.placements).toHaveLength(2);
});
