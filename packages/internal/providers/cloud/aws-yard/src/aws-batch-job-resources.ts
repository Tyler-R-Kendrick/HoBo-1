import {
	ComputeEnvironment,
	JobDefinition,
	JobQueue,
} from "@alchemy.run/aws/Batch";
import * as Effect from "effect/Effect";

export function buildAwsBatchJobResources(
	jobName: string,
	options: {
		readonly image: string;
		readonly executionRoleArn: string;
		readonly jobRoleArn?: string;
		readonly maxvCpus: number;
	},
	environment?: Parameters<typeof JobDefinition>[1] extends infer P
		? P extends { environment?: infer E }
			? E
			: never
		: never,
) {
	const { image, executionRoleArn, jobRoleArn, maxvCpus } = options;
	return Effect.gen(function* () {
		const compute = yield* ComputeEnvironment(`${jobName}-compute`, {
			managementType: "MANAGED",
			type: "FARGATE",
			maxvCpus,
		});
		const primary = yield* JobQueue(jobName, {
			computeEnvironments: [compute.computeEnvironmentArn],
		});
		const properties: Parameters<typeof JobDefinition>[1] = {
			image,
			executionRoleArn,
			platformCapabilities: ["FARGATE"],
			vcpus: 0.25,
			memory: 512,
			retryAttempts: 1,
			timeout: "1 hour",
		};
		if (jobRoleArn !== undefined) properties.jobRoleArn = jobRoleArn;
		if (environment !== undefined) properties.environment = environment;
		const definition = yield* JobDefinition(
			`${jobName}-definition`,
			properties,
		);
		return {
			primary,
			resources: [compute, primary, definition],
			boundDependencies: [],
		};
	});
}
