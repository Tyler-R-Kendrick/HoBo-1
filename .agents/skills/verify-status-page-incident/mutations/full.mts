import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	occurrences,
	replaceOccurrence,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string, number, number])[] =
	[
	[
		"update-marker",
		"if (!prior)",
		"if (false)",
		2,
		0
	],
	[
		"resolution-marker",
		"if (!prior)",
		"if (false)",
		2,
		1
	],
	[
		"impact-backfill",
		"impact: needsImpact ? impact : existing.impact,",
		"impact: existing.impact,",
		1,
		0
	],
	[
		"first-open-impact",
		"impact: needsImpact ? impact : existing.impact,",
		"impact: impact,",
		1,
		0
	],
	[
		"consume-marker",
		"delete pending[incident.id];",
		"",
		1,
		0
	],
	[
		"marker-isolation",
		"...base.pendingIncidentOpens,",
		"",
		2,
		1
	],
	[
		"open-regression",
		"state: mergedState,",
		"state: \"investigating\",",
		1,
		0
	],
	[
		"late-state-merge",
		"? advanceIncidentState(existing.state, state)",
		"? existing.state",
		1,
		0
	],
	[
		"resolution-time",
		"if (mergedState === \"resolved\" && incident.resolvedAt === undefined)\n\t\t\tincident.resolvedAt = event.ts;",
		"",
		1,
		0
	],
	[
		"update-regression",
		"const state = advanceIncidentState(existing.state, nextState);",
		"const state = nextState;",
		1,
		0
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-status-page-incident",
	prefix: "hobo-status-incident-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after, count, index]) => ({
		STATUS_INCIDENT_VERIFY_PACKAGE_ROOT: mutatePackage(
			temp,
			"packages/internal/observability/status-page",
			"status-page",
			"src/projection.ts",
			(original) => {
				const found = occurrences(original, before);
				if (found !== count)
					throw new Error(
						`${name}: expected ${count} mutation sites, found ${found}`,
					);
				return replaceOccurrence(original, before, after, index);
			},
		),
	}),
	killed: (output) =>
		assertionFailure(output, "FAIL  test/incident-backfill.test.ts >"),
	timeoutMs: 900_000,
	workers: workerCount("STATUS_INCIDENT_MUTATION_WORKERS", 2),
});
