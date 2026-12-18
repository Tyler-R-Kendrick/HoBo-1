/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion */
import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	alchemyTarget,
	type ObservedFinancialBinding,
	ResourceScopeSchema,
} from "../src/index.js";
import {
	type AlchemyCompositeGuard,
	inspectAlchemyPlan,
	reinspectAlchemyPlan,
} from "../src/plan.js";

function fixture() {
	const binding = {
		sid: "send-email",
		action: "create",
		data: { kind: "mail", limit: 3 },
	};
	const node = {
		resource: {
			FQN: "worker",
			Type: "Spec.Worker",
			LogicalId: "worker",
			Props: {},
			RemovalPolicy: "destroy",
		},
		action: "create",
		provider: { version: "1" },
		state: undefined,
		bindings: [binding],
		downstream: [],
		props: {},
	};
	const plan = {
		stack: { name: "App", stage: "test" },
		resources: [
			{ fqn: "worker", resourceType: "Spec.Worker", action: "create" },
		],
		actions: [],
		native: {
			resources: { worker: node },
			deletions: {},
			actions: {},
			actionDeletions: {},
			cycleMembers: new Set<string>(),
			output: {},
			destroy: false,
		},
	};
	const target = alchemyTarget({
		targetId: "yard",
		tenantId: "tenant",
		stackName: "App",
		stage: "test",
		programResourceId: "app",
		sourceDigest: `sha256:${"a".repeat(64)}`,
		inventoryEvidenceRef: "inventory:1",
		resources: [
			{
				resourceId: "worker",
				resourceType: "Spec.Worker",
				providerId: "cloud",
				providerAccountRef: "account",
				productId: "compute",
			},
		],
	});
	const guard: AlchemyCompositeGuard = {
		proofRef: "host:proof",
		environmentDigest: `sha256:${"b".repeat(64)}`,
		sourceRequirements: [],
		verifyEnvironment: () => true,
		verifyPlan: () => true,
	};
	const inspect = () => inspectAlchemyPlan(plan as never, target, guard);
	return { binding, node, plan, target, guard, inspect };
}

describe("plan binding financial coverage", () => {
	it("refuses a binding when the host has not declared its financial coverage", () => {
		const f = fixture();
		expect(f.inspect).toThrow("BINDING_FINANCIAL_MISSING_COVERAGE");
	});
	it("requires the separate subject in the target and binds the declaration to the real plan", () => {
		const f = fixture();
		const seen: string[] = [];
		Object.assign(f.guard, {
			bindingFinancialCoverage: {
				declare: (observation: { fingerprint: string }) => {
					seen.push(observation.fingerprint);
					return {
						...observation,
						coverage: "separate",
						subject: {
							resourceId: "worker/mail",
							providerId: "cloud",
							providerAccountRef: "account",
							productId: "mail",
						},
					};
				},
				verify: () => true,
			},
		});
		expect(f.inspect).toThrow("TARGET_INVENTORY_INCOMPLETE");
		f.target.resources.push(
			create(ResourceScopeSchema, {
				resourceId: "worker/mail",
				resourceType: "alchemy:binding",
				providerId: "cloud",
				providerAccountRef: "account",
				productId: "mail",
			}),
		);
		const first = f.inspect().digest;
		expect(seen[0]).toMatch(/^sha256:[a-f0-9]{64}$/u);
		f.binding.data.limit++;
		expect(f.inspect().digest).not.toBe(first);
	});
	it("revalidates host coverage and rejects extra financial scopes", () => {
		const f = fixture();
		let allowed = true;
		Object.assign(f.guard, {
			bindingFinancialCoverage: {
				declare: (observation: ObservedFinancialBinding) => ({
					...observation,
					coverage: "included",
				}),
				verify: () => allowed,
			},
		});
		const inspected = f.inspect();
		expect(inspected.revalidateSources()).toBe(true);
		allowed = false;
		expect(inspected.revalidateSources()).toBe(false);
		expect(f.inspect).toThrow("BINDING_FINANCIAL_DENIED");
		allowed = true;
		f.target.resources.push(
			create(ResourceScopeSchema, {
				resourceId: "extra",
				resourceType: "alchemy:binding",
				providerId: "cloud",
				providerAccountRef: "account",
				productId: "mail",
			}),
		);
		expect(f.inspect).toThrow("TARGET_INVENTORY_INCOMPLETE");
	});
	it("rejects duplicate native bindings and changed declarations", () => {
		const f = fixture();
		Object.assign(f.guard, {
			bindingFinancialCoverage: {
				declare: (observation: ObservedFinancialBinding) => ({
					...observation,
					coverage: "included",
				}),
				verify: () => true,
			},
		});
		f.node.bindings.push({ ...f.binding });
		expect(f.inspect).toThrow("duplicate-observation");
		f.node.bindings.pop();
		Object.assign(f.guard, {
			bindingFinancialCoverage: {
				declare: (observation: ObservedFinancialBinding) => ({
					...observation,
					action: "delete",
					coverage: "included",
				}),
				verify: () => true,
			},
		});
		expect(f.inspect).toThrow("binding-mismatch");
	});
	it("refuses mismatched subject terms and detects revoked coverage", () => {
		const f = fixture();
		const subject = {
			resourceId: "worker/mail",
			providerId: "cloud",
			providerAccountRef: "account",
			productId: "mail",
		};
		Object.assign(f.guard, {
			bindingFinancialCoverage: {
				declare: (observation: ObservedFinancialBinding) => ({
					...observation,
					coverage: "separate",
					subject,
				}),
				verify: () => true,
			},
		});
		f.target.resources.push(
			create(ResourceScopeSchema, {
				...subject,
				resourceType: "alchemy:binding",
				productId: "wrong",
			}),
		);
		expect(f.inspect).toThrow("binding financial subject does not match");
		const scope = f.target.resources[1];
		if (scope === undefined) throw new Error("missing scope");
		scope.productId = "mail";
		expect(f.inspect).not.toThrow();
		subject.providerAccountRef = "different";
		expect(f.inspect).toThrow("binding financial subject does not match");
	});
	it("observes asynchronous host failures and refuses asynchronous coverage", async () => {
		const f = fixture();
		Object.assign(f.guard, {
			bindingFinancialCoverage: {
				declare: () => Promise.reject(new Error("unavailable")),
				verify: () => true,
			},
		});
		expect(f.inspect).toThrow("BINDING_FINANCIAL_INVALID_INVENTORY");
		Object.assign(f.guard, {
			bindingFinancialCoverage: {
				declare: (observation: ObservedFinancialBinding) => ({
					...observation,
					coverage: "included",
				}),
				verify: () => Promise.reject(new Error("unavailable")),
			},
		});
		expect(f.inspect).toThrow("coverage-unverified");
		await new Promise<void>((resolve) => setImmediate(resolve));
	});
	it("refuses a plan changed during host authorization", () => {
		const f = fixture();
		Object.assign(f.guard, {
			bindingFinancialCoverage: {
				declare: (observation: ObservedFinancialBinding) => ({
					...observation,
					coverage: "included",
				}),
				verify: () => true,
			},
			verifyPlan: () => {
				f.binding.data.limit++;
				return true;
			},
		});
		expect(f.inspect).toThrow("native plan changed during verification");
	});
	it("reinspects immutable coverage without calling host callbacks after the final scan", () => {
		const f = fixture();
		let calls = 0;
		Object.assign(f.guard, {
			bindingFinancialCoverage: {
				declare: (binding: ObservedFinancialBinding) => {
					calls++;
					return { ...binding, coverage: "included" };
				},
				verify: () => {
					calls++;
					return true;
				},
			},
		});
		const inspected = f.inspect();
		const verifiedCalls = calls;
		expect(
			reinspectAlchemyPlan(
				f.plan as never,
				f.target,
				f.guard,
				inspected.bindingCoverage,
			),
		).toBe(inspected.digest);
		expect(calls).toBe(verifiedCalls);
		f.binding.data.limit++;
		expect(() =>
			reinspectAlchemyPlan(
				f.plan as never,
				f.target,
				f.guard,
				inspected.bindingCoverage,
			),
		).toThrow("BINDING_FINANCIAL_BINDING_MISMATCH");
		expect(calls).toBe(verifiedCalls);
	});
});
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
