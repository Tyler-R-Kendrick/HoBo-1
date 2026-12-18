import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { alchemyTarget, type FinancialPlan } from "@hobo/iac-alchemy/provider";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
export function fixtureProviders(
	name: string,
	endpoint: string,
	namespace: string,
) {
	return Layer.effect(
		Providers,
		Provider.collection([DurableObjectResource]),
	).pipe(
		Layer.provide(
			Provider.succeed(DurableObjectResource, {
				reconcile: () =>
					Effect.succeed({
						name,
						pool: "pool",
						endpoint,
						namespace,
						token: undefined,
					}),
				delete: () => Effect.void,
			}),
		),
	);
}
export function previewFinancial(plans?: FinancialPlan[]) {
	return {
		assess: (inventory: FinancialPlan) => {
			plans?.push(inventory);
			return { inventory };
		},
		admit: async () => {
			throw new Error("unexpected admission");
		},
		revalidate: () => true,
		uncertain: () => {},
	};
}
export function actorTarget(
	input: Pick<
		Parameters<typeof alchemyTarget>[0],
		| "targetId"
		| "tenantId"
		| "stackName"
		| "programResourceId"
		| "sourceDigest"
		| "inventoryEvidenceRef"
	> & { resourceId: string; providerAccountRef: string },
) {
	const { resourceId, providerAccountRef, ...target } = input;
	return alchemyTarget({
		...target,
		stage: "test",
		resources: [
			{
				resourceId,
				resourceType: "Rivet.DurableObject",
				providerId: "fixture-host",
				providerAccountRef,
				productId: "actor",
			},
		],
	});
}
export function previewProgram(
	stackName: string,
	programId: string,
	deploymentId: string,
) {
	return {
		programId,
		deploymentId,
		resourceId: programId,
		provider: "fixture-host",
		driver: "external",
		action: "apply",
		stackName,
	} as const;
}
