import { z } from "zod";

export const GENERIC_RUNNER_LABELS: ReadonlySet<string> = new Set([
	"self-hosted",
	"linux",
	"x64",
	"arm64",
	"windows",
	"macos",
]);

export const RunnerRoutingLabelSchema = z
	.string()
	.regex(/^[a-z0-9][a-z0-9_.-]{0,79}$/u)
	.refine((label) => !GENERIC_RUNNER_LABELS.has(label), {
		message: "a generic self-hosted label matches any runner",
	});

const whole = (min: number, max: number) => z.number().int().min(min).max(max);

const RunnerRoutingPoolSchema = z
	.object({
		labels: z.array(RunnerRoutingLabelSchema).min(1).max(16),
		runnerNamePrefix: z.string().min(1).max(128),
		maxRunners: whole(0, 10_000),
	})
	.strict();

export const RUNNER_ROUTING_PINS = [
	"auto",
	"fleet",
	"local",
	"github",
] as const;
export type RunnerRoutingPin = (typeof RUNNER_ROUTING_PINS)[number];

export const MERGE_GROUP_POOL_HEALTH = [
	"healthy",
	"degraded",
	"unproven",
] as const;
export type MergeGroupPoolHealth = (typeof MERGE_GROUP_POOL_HEALTH)[number];

export const RunnerRoutingSchema = z
	.object({
		pin: z.enum(RUNNER_ROUTING_PINS),
		queue: z
			.object({ maxWaitSeconds: whole(1, 3600), maxQueued: whole(1, 1000) })
			.strict(),
		labels: z
			.object({
				fleet: RunnerRoutingLabelSchema,
				trunk: RunnerRoutingLabelSchema,
				local: RunnerRoutingLabelSchema,
				github: RunnerRoutingLabelSchema,

				box: RunnerRoutingLabelSchema,
			})
			.strict(),
		localRunner: z.boolean(),

		boxRunner: z.boolean(),
		mainWorkspaceParallelCap: whole(1, 8),
		mainGate: z
			.object({
				reuseMergeQueue: z.boolean(),
			})
			.strict(),
		mergeGroup: z
			.object({
				reusePrFabric: z.boolean(),
				minPoolHealth: z.enum(MERGE_GROUP_POOL_HEALTH),
			})
			.strict(),
		selfUpdate: z
			.object({ enabled: z.boolean(), intervalHours: whole(1, 168) })
			.strict(),
		verdict: z
			.object({
				minFreeRunners: whole(1, 9999),
				enterMs: whole(10_000, 3_600_000),
				exitMs: whole(10_000, 3_600_000),
				stallMs: whole(60_000, 3_600_000),
			})
			.strict(),
		box: z
			.object({
				slots: whole(1, 8),
				trunkSlots: whole(0, 7),
				trunkLend: z.union([z.literal(0), z.literal(1)]),
				prCapWithTrunk: whole(0, 8),
				mergeGroupLeases: whole(1, 8),
				capacityVolatilityMb: whole(0, 1_048_576),
				trunkHeadroomFleetDeferMs: whole(1000, 3_600_000),
				jobAdmission: z.enum(["pull", "push"]),
			})
			.strict()
			.refine((box) => box.trunkSlots < box.slots, {
				message: "trunkSlots must leave at least one shared slot",
			}),
		externalPools: z.array(RunnerRoutingPoolSchema).max(32),
	})
	.strict()
	.meta({ id: "RunnerRouting" });

export type RunnerRouting = Readonly<z.infer<typeof RunnerRoutingSchema>>;

export function parseRunnerRouting(
	value: z.infer<ReturnType<typeof z.json>> | undefined,
): RunnerRouting | undefined {
	const parsed = RunnerRoutingSchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

export function runnerRoutingLabels(
	policy: Pick<RunnerRouting, "labels">,
): ReadonlySet<string> {
	const { fleet, trunk, local, github } = policy.labels;
	return new Set([fleet, trunk, local, github]);
}
