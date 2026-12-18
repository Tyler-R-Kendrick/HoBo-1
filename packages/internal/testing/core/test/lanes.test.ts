import { parseResourceId } from "@hobo/core";
import { yard as catalog } from "@hobo/yards/catalog";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
	CAMP_CREDENTIAL_ENV_VAR,
	createTestHarness,
	deployEphemeralCamp,
	deployInProcess,
	destroyInProcess,
	parseEphemeralCampTarget,
	TestHarnessError,
} from "../src/index.js";
import { CAMP_ENV, fakeBindle } from "./fixtures.js";
import { testYard } from "./test-yard.js";

describe("ephemeral-camp lane gates", () => {
	it("names the credential environment contract", () => {
		expect(CAMP_CREDENTIAL_ENV_VAR).toBe("HOBO_TESTING_CAMP_CREDENTIAL_REF");
	});

	it("refuses without a Yard and does not downgrade to in-process", () => {
		try {
			// @ts-expect-error
			createTestHarness({ lane: "ephemeral-camp" }, { env: CAMP_ENV });
			expect.unreachable("expected a refusal");
		} catch (error) {
			if (!(error instanceof TestHarnessError)) throw error;
			const refusal = error;
			expect(refusal.code).toBe("HARNESS_YARD_REQUIRED");
			expect(refusal.remediation).toContain("Import the configured Yard");
		}
	});

	it("refuses ID-only declarations and inventory-only catalogs", () => {
		const invalid = [
			"test-yard",
			{ providerId: "fixture" },
			catalog("test-yard", { provider: "fixture" }),
		] as const;
		expectTypeOf<
			Extract<
				(typeof invalid)[number],
				Parameters<typeof parseEphemeralCampTarget>[0]
			>
		>().toBeNever();
		for (const yard of invalid) {
			expect(() =>
				// @ts-expect-error
				createTestHarness({ lane: "ephemeral-camp", yard }, { env: CAMP_ENV }),
			).toThrowError(
				expect.objectContaining({
					code: "HARNESS_YARD_INVALID",
					remediation: expect.stringContaining("primitive mappings"),
				}),
			);
		}
	});

	it("refuses a legacy target passed directly to deployment", async () => {
		const report = {
			yardName: "fixture",
			providerId: "fixture",
			credentialRef: CAMP_ENV.HOBO_TESTING_CAMP_CREDENTIAL_REF,
		};
		// @ts-expect-error
		await expect(deployEphemeralCamp(report)).rejects.toMatchObject({
			code: "HARNESS_YARD_INVALID",
		});
	});

	it("refuses when no brokered credential locator is present", () => {
		try {
			parseEphemeralCampTarget(testYard, { VITEST: "true" });
			expect.unreachable("expected a refusal");
		} catch (error) {
			if (!(error instanceof TestHarnessError)) throw error;
			const refusal = error;
			expect(refusal.code).toBe("HARNESS_CREDENTIALS_REQUIRED");
			expect(refusal.remediation).toContain("never degrades to in-process");
		}
	});

	it("refuses a pasted credential value in place of a locator", () => {
		try {
			parseEphemeralCampTarget(testYard, {
				HOBO_TESTING_CAMP_CREDENTIAL_REF: "AKIAIOSFODNN7EXAMPLE",
			});
			expect.unreachable("expected a refusal");
		} catch (error) {
			if (!(error instanceof TestHarnessError)) throw error;
			expect(error.code).toBe("HARNESS_CREDENTIAL_NOT_A_REF");
		}
	});

	it("accepts an explicit Yard plus a brokered locator", () => {
		const target = parseEphemeralCampTarget(testYard, CAMP_ENV);
		expect(target.yard).toBe(testYard);
		expectTypeOf(target.yard).toEqualTypeOf<typeof testYard>();
		expect(target).toEqual({
			yard: testYard,
			yardName: testYard.name,
			providerId: testYard.providerId,
			credentialRef: "hobo-secret://tenant-1/test-yard/deploy",
		});
		expect(Object.isFrozen(target)).toBe(true);
	});

	it("refuses at deploy rather than serving an in-process graph", async () => {
		const harness = createTestHarness(
			{ lane: "ephemeral-camp", yard: testYard },
			{ env: CAMP_ENV },
		);
		await expect(harness.deploy(fakeBindle())()).rejects.toMatchObject({
			code: "HARNESS_LANE_UNIMPLEMENTED",
		});
	});
});

describe("in-process lane", () => {
	it("opens a real loopback listener for a resolved entrypoint", async () => {
		const deployment = await deployInProcess(fakeBindle(), "test");
		try {
			const handle = deployment.handles.get("api");
			expect(handle?.fidelity).toBe("simulated");
			expect(handle?.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
			const response = await fetch(`${handle?.endpoint}/`);
			expect(response.status).toBe(200);
			expect(await response.text()).toBe("ok");
		} finally {
			await destroyInProcess(deployment);
		}
	});

	it("labels resources with no engine behind them as mocked", async () => {
		const deployment = await deployInProcess(fakeBindle(), "test");
		try {
			expect(deployment.handles.get("db")?.fidelity).toBe("simulated");
			expect(deployment.handles.get("db")?.endpoint).toBeUndefined();
			expect(deployment.handles.get("cache")?.fidelity).toBe("simulated");
		} finally {
			await destroyInProcess(deployment);
		}
	});

	it("labels container/wasm-component handles camp-only", async () => {
		const deployment = await deployInProcess(
			fakeBindle({
				resources: {
					box: { kind: "container" },
					comp: { kind: "wasm-component" },
				},
				handlers: {},
			}),
			"test",
		);
		try {
			expect(deployment.handles.get("box")?.fidelity).toBe("camp-only");
			expect(deployment.handles.get("comp")?.fidelity).toBe("camp-only");
		} finally {
			await destroyInProcess(deployment);
		}
	});

	it("resolves bindings through runtime-local's local binding resolver", async () => {
		const deployment = await deployInProcess(fakeBindle(), "test");
		try {
			const resolved = await deployment.resolver.resolve(
				parseResourceId("db"),
				"locator",
			);
			expect(resolved).toEqual({
				value: "hobo-test://test/data/db",
				source: "runtime-local",
			});
		} finally {
			await destroyInProcess(deployment);
		}
	});

	it("destroys in reverse dependency order", async () => {
		const deployment = await deployInProcess(fakeBindle(), "test");
		const order = await destroyInProcess(deployment);
		expect(order).toEqual(["api", "db", "cache"]);
	});
});
