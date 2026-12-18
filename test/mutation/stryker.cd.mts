import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";

type Shard = Readonly<{ mutate: readonly string[] }>;

const base: {
	mutate: string[];
	plugins: string[];
} = JSON.parse(
	readFileSync(new URL("./stryker.cd.json", import.meta.url), "utf8"),
);

const SHARDS = new Map<string, Shard>([
	[
		"1",
		{
			mutate: [
				"packages/internal/cd/core/src/fanout/schedule.ts",
				"packages/internal/cd/core/src/verification/evaluate.ts",
				"packages/internal/cd/core/src/freight/manifest.ts",
			],
		},
	],
	[
		"2",
		{
			mutate: [
				"packages/internal/cd/core/src/placement/decide.ts",
				"packages/internal/cd/resolver-components/src/egress.ts",
				"packages/internal/cd/resolver-components/src/secrets.ts",
				"packages/internal/cd/resolver-components/src/manifest.ts",
			],
		},
	],
	[
		"3",
		{
			mutate: [
				"packages/internal/cd/core/src/reconcile/transport.ts",
				"packages/internal/cd/core/src/fanout/classify.ts",
				"packages/internal/cd/core/src/verification/stats.ts",
			],
		},
	],
]);

const name = process.env.HOBO_MUTATION_SHARD ?? "";
const shard = SHARDS.get(name);
if (name !== "" && shard === undefined)
	throw new Error(
		`HOBO_MUTATION_SHARD must be one of ${[...SHARDS.keys()].join(", ")}`,
	);
const lane = [...new Set([...SHARDS.values()].flatMap((s) => s.mutate))];
if (lane.sort().join() !== [...base.mutate].sort().join())
	throw new Error("the cd shards must cover the lane's mutate list exactly");

process.env.HOBO_VITEST_KEEP_IDLE_WORKERS ??= "1";
const typecheck = process.env.HOBO_MUTATION_TYPECHECK ?? "";
if (!["", "0", "1", "typescript"].includes(typecheck))
	throw new Error("HOBO_MUTATION_TYPECHECK must be 0, 1 (tsrs) or typescript");

export default Object.assign(Object.create(null), base, {
	...(typecheck === "1" && {
		checkers: ["tsrs"],
		plugins: [...base.plugins, "./test/mutation/tsrs-checker.mts"],
		tsconfigFile: "test/mutation/tsconfig.cd.json",
	}),
	...(typecheck === "typescript" && {
		checkers: ["typescript"],
		tsconfigFile: "test/mutation/tsconfig.cd.json",
		concurrency: availableParallelism() * 2,
	}),
	...(shard && {
		mutate: shard.mutate,
		incrementalFile: `reports/mutation/cd-${name}-incremental.json`,
	}),
});
