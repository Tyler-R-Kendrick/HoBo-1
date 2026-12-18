import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseManifest } from "@hobo/bindles";
import { plan } from "../dist/planner/plan.js";

const output = execFileSync(
	process.env.HOBO_Z3 ?? "z3",
	[fileURLToPath(new URL("SharedAllowance.smt2", import.meta.url))],
	{ encoding: "utf8" },
);
if (output.trim() !== "sat\nunsat") throw new Error(output);
const resourceNames = ["app", "worker"];
function makeManifest(resourceNames: string[]) {
	return parseManifest({
		schema: "hobo.manifest/v1",
		componentHost: { kind: "wasm", version: "1" },
		resources: Object.fromEntries(
			resourceNames.map((name) => [
				name,
				{
					type: "component.v1",
					image: "oci://example/app",
					runtime: "wasm",
					exports: ["wasi:http/incoming-handler"],
				},
			]),
		),
	});
}
const manifest = makeManifest(resourceNames);
const ids = ["a", "b"];
const registry = {
	catalogHash: "sha256:test",
	providers: () => ids,
	definitions: () =>
		ids.map((id) => ({
			id,
			providerId: id,
			port: "compute",
			features: ["http"],
			regions: ["us"],
			specificity: 1,
			priority: 0,
			cost: { sku: id, marginalPrice: "1", unit: "request" },
			satisfies: () => ({ kind: "full" as const }),
		})),
};
const end = 31 * 24 * 3600000;
let cases = 0;
for (let early = 0; early <= 3; early++)
	for (let late = 0; late <= 3; late++)
		for (let cap = 0; cap <= 4; cap++) {
			const quotes = resourceNames.flatMap((resourceName) =>
				ids.map((id) => ({
					id: resourceName + id,
					resourceName,
					definitionId: id,
					providerId: id,
					providerAccountId: id,
					currency: "USD",
					rateMicros: id === "a" ? late : resourceName === "app" ? early : 4,
					billingUnit: "request",
					billingPeriodMs: 0,
					source: "https://example.test/terms",
					observedAtMs: 1000,
					validUntilMs: end,
					liabilityEndsAtMs: 3601000,
					entitlementId: id === "a" ? "shared" : "",
					minimumQuantity: 0,
					roundUpQuantity: false,
				})),
			);
			const hostingBudget = {
				nowMs: 1000,
				horizonEndMs: 3601000,
				maxObservationAgeMs: 1000,
				budget: {
					budgetId: "hosting",
					tenantId: "tenant",
					scopeId: "camp:prod",
					periodId: "period:one",
					policyRevision: "r1",
					ledgerSeq: 1,
					currency: "USD",
					periodStartMs: 0,
					periodEndMs: end,
					capMicros: cap,
					settledMicros: 0,
					committedMicros: 0,
					unresolvedMicros: 0,
					recoveryReserveMicros: 0,
					observedAtMs: 1000,
					validUntilMs: end,
					providerAccountId: "",
				},
				quotes,
				usages: resourceNames.map((resourceName) => ({
					resourceName,
					unit: "request",
					expectedQuantity: 1,
					boundedQuantity: 1,
				})),
				entitlements: [
					{
						id: "shared",
						providerAccountId: "a",
						currency: "USD",
						unit: "request",
						remainingQuantity: 1,
						validUntilMs: end,
						definitionIds: ["a"],
						periodId: "period:one",
					},
				],
				providerBudgets: [],
			};
			const result = plan(
				manifest,
				{ deploymentId: "deploy", objective: "min-cost", hostingBudget },
				registry,
			);
			const optimum = Math.min(early, late);
			if (
				result.ok !== optimum <= cap ||
				(result.ok &&
					(result.hostingCommitment?.expectedMicros !== optimum ||
						result.hostingCommitment.reservedMicros !== optimum))
			)
				throw new Error(JSON.stringify({ early, late, cap, optimum, result }));
			if (
				result.ok &&
				early < late &&
				result.plan.resources[0]?.provider !== "b"
			)
				throw new Error("shared allowance spent too early");
			if (early === 0 && late === 0 && cap === 0) {
				for (const size of [7, 8]) {
					const names = Array.from({ length: size }, (_, i) => `job${i}`);
					const expanded = makeManifest(names);
					const budget = {
						...hostingBudget,
						usages: names.map((resourceName) => ({
							...hostingBudget.usages[0],
							resourceName,
						})),
						quotes: names.flatMap((resourceName) =>
							ids.map((id, index) => ({
								...quotes[index],
								resourceName,
								id: resourceName + id,
								rateMicros: 0,
								entitlementId: "",
							})),
						),
					};
					const boundary = plan(
						expanded,
						{
							deploymentId: "deploy",
							objective: "min-cost",
							hostingBudget: budget,
						},
						registry,
					);
					if (
						size === 7
							? !boundary.ok
							: boundary.ok ||
								boundary.remediations[0]?.code !== "budget.search-incomplete"
					)
						throw new Error(`unexpected completion at ${size}`);
				}
			}
			cases++;
		}
console.log(cases, "shared allowance refinements verified");
