import * as Schema from "effect/Schema";

export const PositiveMinutes = Schema.Int.check(
	Schema.isGreaterThanOrEqualTo(1),
).pipe(Schema.brand("PositiveMinutes"));
export type PositiveMinutes = typeof PositiveMinutes.Type;

export const RunnerTier = Schema.Literals([
	"local",
	"hostinger",
	"agent37",
	"boat",
	"hosted",
]);
export type RunnerTier = typeof RunnerTier.Type;

export const PoolRole = Schema.Literals(["primary", "overflow", "last-resort"]);
export type PoolRole = typeof PoolRole.Type;

export const RunnerPoolHealth = Schema.Literals([
	"healthy",
	"degraded",
	"unhealthy",
]);
export type RunnerPoolHealth = typeof RunnerPoolHealth.Type;

export const JobRequirements = Schema.Struct({
	minutes: PositiveMinutes,
	needsDocker: Schema.Boolean,
	isolationRequired: Schema.Boolean,
	publicRepository: Schema.Boolean,
});
export type JobRequirements = typeof JobRequirements.Type;
