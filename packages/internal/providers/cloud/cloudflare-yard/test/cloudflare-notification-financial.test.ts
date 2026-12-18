import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Providers } from "@alchemy.run/cloudflare/Providers";
import { Worker } from "@alchemy.run/cloudflare/Workers/Worker";
import {
	type AlchemyCompositeGuard,
	alchemyTarget,
	createAlchemyIacProvider,
	type FinancialPlan,
	mapBindleToAlchemy,
	type ObservedFinancialBinding,
} from "@hobo/iac-alchemy";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
import { cloudflareBindleMappers } from "../src/cloudflare.js";
import { expectCompleteCloudflarePricing } from "./fixtures/cloudflare-financial-spec.js";
import { application } from "./fixtures/cloudflare-notification-app.js";
import { testStateOwnership } from "./route-fixture.js";

it("requires verified pricing coverage for the native email binding", async () => {
	const directory = mkdtempSync(join(tmpdir(), "hobo-cf-notify-plan-"));
	const previous = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = join(directory, "auth");
	try {
		const main = fileURLToPath(
			new URL("./fixtures/cloudflare-notification-app.ts", import.meta.url),
		);
		const sourceDigest = `sha256:${"a".repeat(64)}`;
		const environmentDigest = `sha256:${"b".repeat(64)}`;
		const plans: FinancialPlan[] = [];
		const subject = {
			resourceId: "web/mail",
			providerId: "cloudflare",
			providerAccountRef: "account-a",
			productId: "synthetic",
		};
		const makeProvider = (covered: boolean) => {
			const program = mapBindleToAlchemy(
				application,
				cloudflareBindleMappers({
					workerModules: { web: main },
					sourceFence: {
						sourceDigest,
						environmentDigest,
						proofRef: "host:test",
						verify: () => true,
					},
				}),
				{ assessRequirements: () => ({ status: "supported" as const }) },
			);
			const worker = Provider.succeed(Worker as never, {
				precreate: () => Effect.die(new Error("unexpected provider effect")),
				reconcile: () => Effect.die(new Error("unexpected provider effect")),
				delete: () => Effect.void,
			});
			const providers = Layer.effect(
				Providers,
				Provider.collection([Worker]),
			).pipe(Layer.provide(worker));
			const baseComposite: AlchemyCompositeGuard = {
				proofRef: "host:test",
				environmentDigest,
				sourceRequirements: [
					{
						resourceId: "web",
						resourceType: Worker.Type,
						bindleName: "app",
						applicationName: "web",
						sourceKind: "worker",
						sourcePath: main,
					},
				],
				verifyEnvironment: () => true,
				verifyPlan: ({ bindingCoverage }) => bindingCoverage.length === 1,
			};
			const composite: AlchemyCompositeGuard = covered
				? {
						...baseComposite,
						bindingFinancialCoverage: {
							declare: (binding: ObservedFinancialBinding) => ({
								...binding,
								coverage: "separate",
								subject,
							}),
							verify: (binding: ObservedFinancialBinding) =>
								binding.ownerId === "web" &&
								binding.bindingId === "HOBO_NOTIFY_mail" &&
								binding.action === "create",
						},
					}
				: baseComposite;
			return createAlchemyIacProvider({
				stack: Stack(
					"Demo",
					{ providers, state: inMemoryState() },
					program.pipe(Effect.map(() => ({}))),
				),
				stateOwnership: testStateOwnership,
				runtimeLayer: Alchemist.layer(),
				runtimeDirectory: join(directory, covered ? "covered" : "missing"),
				target: alchemyTarget({
					targetId: "yard",
					tenantId: "tenant-a",
					stackName: "Demo",
					stage: "test",
					programResourceId: "app",
					sourceDigest,
					inventoryEvidenceRef: "inventory:1",
					resources: [
						{
							resourceId: "web",
							resourceType: Worker.Type,
							providerId: "cloudflare",
							providerAccountRef: "account-a",
							productId: "synthetic",
						},
						{ ...subject, resourceType: "alchemy:binding" },
					],
				}),
				composite,
				financial: {
					assess: (plan) => {
						plans.push(plan);
						return { plan };
					},
					admit: async () => {
						throw new Error("unexpected admission");
					},
					revalidate: () => false,
					uncertain: () => {},
				},
			});
		};
		const request = {
			programId: "p",
			deploymentId: "d",
			resourceId: "app",
			provider: "cloudflare",
			driver: "external" as const,
			action: "apply" as const,
			stackName: "Demo",
		};
		await expect(makeProvider(false).preview(request)).rejects.toThrow(
			"BINDING_FINANCIAL_MISSING_COVERAGE",
		);
		expect(plans).toHaveLength(0);
		await makeProvider(true).preview(request);
		expect(plans).toHaveLength(1);
		const plan = plans[0];
		if (!plan) throw new Error("financial preview missing");
		expect(
			plan.resources.map((resource) => resource.resourceId).sort(),
		).toEqual(["web", "web/mail"]);
		expectCompleteCloudflarePricing(plan, ["web", "web/mail"]);
	} finally {
		if (previous === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = previous;
		rmSync(directory, { recursive: true, force: true });
	}
}, 120_000);
