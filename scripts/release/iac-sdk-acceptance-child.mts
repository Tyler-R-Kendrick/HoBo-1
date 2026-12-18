import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import type {
	IacRoutingExpectation,
	UnpricedIacExpectation,
} from "@hobo-labs/engine/matching";
import type { IacFinancialExpectation } from "@hobo-labs/engine/matching/broker";
import { Yard as awsYard } from "@hobo-labs/platform-sdk/providers/aws";
import { awsFargateContainerMappers } from "@hobo-labs/platform-sdk/providers/aws/container";
import { Yard as cloudflareYard } from "@hobo-labs/platform-sdk/providers/cloudflare";
import type { FinancialExpectation } from "@hobo-labs/platform-sdk/provisioning/alchemy";
import { mapBindleToAlchemy } from "@hobo-labs/platform-sdk/provisioning/alchemy";
import { createRivetBindleKvMappers } from "@hobo-labs/platform-sdk/provisioning/alchemy/rivet/bindle-kv-mapper";
import { createRivetSchedulerMapper } from "@hobo-labs/platform-sdk/provisioning/alchemy/rivet/scheduler-mapper";
import { createRivetSchedulerActor } from "@hobo-labs/platform-sdk/runtimes/rivet";
import { bindle } from "@hobo-labs/sdk";
import * as Provider from "alchemy/Provider";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { setup } from "rivetkit";

type Assert<T extends true> = T;
type Assignable<From, To> = [From] extends [To] ? true : false;
export type PricedSelectionPassesToProvider = Assert<
	Assignable<IacRoutingExpectation, FinancialExpectation>
>;
export type UnpricedSelectionPassesToProvider = Assert<
	Assignable<UnpricedIacExpectation, FinancialExpectation>
>;
export type ProviderSelectionPassesToBroker = Assert<
	Assignable<FinancialExpectation, IacFinancialExpectation>
>;
export type PricedSelectionRequiresMode = Assert<
	Assignable<
		Omit<IacRoutingExpectation, "kind">,
		FinancialExpectation
	> extends false
		? true
		: false
>;

/* oxlint-disable anti-slop/no-runtime-typeof */
if (
	![
		awsYard,
		cloudflareYard,
		mapBindleToAlchemy,
		createRivetBindleKvMappers,
		awsFargateContainerMappers,
	].every((value) => typeof value === "function")
)
	throw new Error("Staged IaC SDK exports are unavailable");
/* oxlint-enable anti-slop/no-runtime-typeof */

const scheduler = createRivetSchedulerActor({
	actorName: "scheduler",
	semanticDigest: `sha256:${"a".repeat(64)}`,
	maxSchedules: 4,
	maxInFlight: 2,
	authorize: () => true,
	verifyFire: () => true,
	onFire: () => {},
});
const registry = setup({
	use: { scheduler: scheduler.actor },
	noWelcome: true,
});
const schedulerMapper = createRivetSchedulerMapper({
	main: "/src/scheduler-main.ts",
	resourceName: "scheduler",
	bindleName: "shop",
	sourceDigest: scheduler.semanticDigest,
	sourceFence: {
		sourceDigest: scheduler.semanticDigest,
		environmentDigest: scheduler.semanticDigest,
		proofRef: "test:scheduler",
		verify: () => true,
	},
	poolDigest: `sha256:${"b".repeat(64)}`,
	isolationDigest: `sha256:${"c".repeat(64)}`,
	poolHost: {
		deployExternal: () => Effect.void,
		deployDockerfile: () => Effect.void,
		deployCrate: () => Effect.void,
	},
	registry,
	binding: scheduler,
	verifySource: (claim) =>
		claim.binding === scheduler && claim.registry === registry,
});
const schedulerApp = bindle("shop", (b) => ({ scheduler: b.schedule() }));
const mappedScheduler = await Effect.runPromise(
	mapBindleToAlchemy(
		schedulerApp,
		{ schedule: schedulerMapper },
		{
			assessRequirements: () => ({ status: "supported" }),
		},
	).pipe(
		Effect.provideService(StackContext, {
			name: "Shop",
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		}),
		Effect.provide(
			Layer.effect(
				Providers,
				Provider.collection([DurableObjectResource]),
			).pipe(
				Layer.provide(
					Provider.succeed(DurableObjectResource, {
						reconcile: () =>
							Effect.succeed({
								name: "scheduler",
								pool: "pool",
								endpoint: "https://rivet.test",
								namespace: "test",
								token: undefined,
							}),
						delete: () => Effect.void,
					}),
				),
			),
		),
	),
);
if (
	mappedScheduler.resources.length !== 1 ||
	mappedScheduler.primary.scheduler?.Type !== "Rivet.DurableObject" ||
	mappedScheduler.primary.scheduler !== mappedScheduler.resources[0]
)
	throw new Error("Staged Rivet scheduler did not map to its durable object");
