import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"late-label",
		"? (existing?.label ?? data.componentLabel ?? data.componentId)",
		"? (data.componentLabel ?? existing?.label ?? data.componentId)"
	],
	[
		"label-type",
		"isStringValue(componentLabel)",
		"true"
	],
	[
		"label-empty",
		"componentLabel.length > 0",
		"true"
	],
	[
		"late-status",
		"status: isLate ? (existing?.status ?? status) : status,",
		"status: status,"
	],
	[
		"late-time",
		"? (existing?.lastSignalAt ?? data.measuredAt)",
		"? data.measuredAt"
	],
	[
		"late-attainment",
		"attainment: isLate ? (existing?.attainment ?? attainment) : attainment,",
		"attainment: attainment,"
	],
	[
		"late-target",
		"target: isLate ? (existing?.target ?? data.target) : data.target,",
		"target: data.target,"
	],
	[
		"late-history",
		"date === undefined\n",
		"date === undefined || isLate\n"
	],
	[
		"tie-order",
		"Date.parse(data.measuredAt) < Date.parse(existing.lastSignalAt)",
		"Date.parse(data.measuredAt) <= Date.parse(existing.lastSignalAt)"
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-status-page-signal-order",
	prefix: "hobo-status-signal-order-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		STATUS_SIGNAL_ORDER_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "packages/internal/observability/status-page", "status-page", "src/projection.ts", (original) =>
			replaceUnique(original, name, before, after),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/signal-order.test.ts >"),
	timeoutMs: 900_000,
	workers: workerCount("STATUS_SIGNAL_ORDER_MUTATION_WORKERS", 2),
});
