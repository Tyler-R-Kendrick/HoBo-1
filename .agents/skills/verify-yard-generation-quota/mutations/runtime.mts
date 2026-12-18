import { fileURLToPath } from "node:url";
import {
	controlledVitestMutants,
	occurrences,
	pythonRepr,
	replaceOnce,
} from "../../../../scripts/checks/mutation-harness.mts";

const repo =
	process.env.BROKER_GENERATION_QUOTA_VERIFY_REPO ||
	fileURLToPath(new URL("../../../..", import.meta.url));

const cases: readonly (readonly [
	string,
	readonly (readonly [string, string])[],
	string,
])[] = [
	["concurrency", [["if (concurrent >= request.maxConcurrentGenerations)", "if (false)"]], "serializes capacity"],
	["tenant", [["if (tenant >= request.maxYardsPerTenant)", "if (false)"]], "counts baseline and ready Yards"],
	["baseline", [["generation_quota_baseline WHERE owner_tenant_id=?)", "generation_quota_baseline WHERE owner_tenant_id=? AND 0)"]], "counts baseline and ready Yards"],
	["ready-evidence", [["const verifyReady = options.verifyReady;", "const verifyReady = () => true;"]], "serializes capacity"],
	["ready-tenant-binding", [["claim.ownerTenantId !== request.ownerTenantId ||", "false ||"], ["current.ownerTenantId !== request.ownerTenantId ||", "false ||"]], "requires ready evidence to match"],
	["retry-plan-binding", [["claim.planHash === request.planHash &&", "true &&"]], "binds idempotent retries"],
	["ready-yard-count", [["generation_quota_claims WHERE owner_tenant_id=?) AS count", "generation_quota_claims WHERE owner_tenant_id=? AND status='pending') AS count"]], "counts baseline and ready Yards"],
	["persistent-database", [["!isJsonString(main?.file) || !nonblank(main.file)", "false"]], "in-memory SQLite databases disguised"],
	["fixed-limits", [["request.maxConcurrentGenerations !== maxConcurrentGenerations ||\n\t\t\t\trequest.maxYardsPerTenant !== maxYardsPerTenant", "false"]], "counts baseline and ready Yards"],
	["stored-limits", [["scopeId: options.scopeId,\n\t\tmaxConcurrentGenerations,\n\t\tmaxYardsPerTenant,\n\t\tyards: baseline,", "scopeId: options.scopeId,\n\t\tyards: baseline,"]], "preserves claims across connections"]
];

await controlledVitestMutants({
	repo,
	prefix: "hobo-generation-quota-mutants-",
	source: "packages/internal/economics/broker",
	scratchName: "broker",
	config: fileURLToPath(new URL("../models/vitest.config.mts", import.meta.url)),
	assertion: true,
	cases: cases.map(([name, replacements, pattern]) => ({
		name,
		file: "src/yard-placement/generation-quota.ts",
		test: "test/yard-generation-quota.test.ts",
		pattern,
		early: true,
		mutate: (original) =>
			replacements.reduce((changed, [before, after]) => {
				if (occurrences(changed, before) !== 1)
					throw new Error(
						`${name}: expected one match for ${pythonRepr(before)}`,
					);
				return replaceOnce(changed, before, after);
			}, original),
	})),
});
