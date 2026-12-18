import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FinancialPlan } from "@hobo/iac-alchemy-contracts/port";
import { inMemoryState, Resource, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import { afterEach, expect, it } from "vitest";
import type {
	DeclaredBindingCoverage,
	ObservedFinancialBinding,
} from "../src/binding-financial-inventory.js";
import { alchemyTarget, createAlchemyIacProvider } from "../src/index.js";
import { testStateOwnership } from "./route-fixture.js";

type Widget = Resource<"Spec.Widget", object, { id: string }, { kind: string }>;
const Widget = Resource<Widget>("Spec.Widget");
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

it("adds a real Alchemy binding's verified subject to the plan sent to pricing", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hb-bind-"));
	dirs.push(dir);
	const plans: FinancialPlan[] = [];
	const stack = Stack(
		"App",
		{
			providers: Provider.succeed(Widget, {
				reconcile: () => Effect.succeed({ id: "widget" }),
				delete: () => Effect.void,
			}),
			state: inMemoryState(),
		},
		Effect.gen(function* () {
			const widget = yield* Widget("widget", {});
			yield* widget.bind("mail", { kind: "email" });
			return {};
		}),
	);
	const subject = {
		resourceId: "widget/mail",
		providerId: "cloud",
		providerAccountRef: "account",
		productId: "email",
	};
	const provider = createAlchemyIacProvider({
		stack,
		runtimeLayer: Alchemist.layer(),
		runtimeDirectory: join(dir, "runtime"),
		stateOwnership: testStateOwnership,
		composite: {
			proofRef: "host:proof",
			environmentDigest: `sha256:${"b".repeat(64)}`,
			sourceRequirements: [],
			verifyEnvironment: () => true,
			verifyPlan: ({ bindingCoverage }) => bindingCoverage.length === 1,
			bindingFinancialCoverage: {
				declare: (
					binding: ObservedFinancialBinding,
				): DeclaredBindingCoverage => ({
					...binding,
					coverage: "separate",
					subject,
				}),
				verify: ({ bindingId, ownerId }) =>
					bindingId === "mail" && ownerId === "widget",
			},
		},
		target: alchemyTarget({
			targetId: "target",
			tenantId: "tenant",
			stackName: "App",
			stage: "test",
			programResourceId: "app",
			sourceDigest: `sha256:${"a".repeat(64)}`,
			inventoryEvidenceRef: "inventory:1",
			resources: [
				{
					resourceId: "widget",
					resourceType: "Spec.Widget",
					providerId: "cloud",
					providerAccountRef: "account",
					productId: "compute",
				},
				{ ...subject, resourceType: "alchemy:binding" },
			],
		}),
		financial: {
			assess: (plan) => {
				plans.push(plan);
				return { plan };
			},
			admit: async () => {
				throw new Error("not used");
			},
			revalidate: () => true,
			uncertain: () => {},
		},
	});
	await provider.preview({
		programId: "p",
		deploymentId: "d",
		resourceId: "app",
		provider: "test",
		driver: "external",
		action: "apply",
		stackName: "App",
		operationGeneration: "generation-1",
	});
	expect(plans).toHaveLength(1);
	expect(plans[0]?.resources).toEqual(
		expect.arrayContaining([
			subject,
			{
				resourceId: "widget",
				providerId: "cloud",
				providerAccountRef: "account",
				productId: "compute",
			},
		]),
	);
});
