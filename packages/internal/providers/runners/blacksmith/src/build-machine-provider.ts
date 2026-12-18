import type {
	BuildMachineProvider,
	CreditBudget,
	ExecutionHostBuild,
	GithubActionsClient,
	ImageRef,
	RunTrackingOptions,
} from "@hobo/runners-github";
import {
	BUILD_MACHINE_CATEGORY,
	CreditExhaustedError,
	OCI_IMAGE_MANIFEST_MEDIA_TYPE,
	trackWorkflowRun,
} from "@hobo/runners-github";

import {
	BLACKSMITH_PROVIDER_ID,
	BLACKSMITH_RUNS_ON_DEFAULT,
	executionHostManifest,
} from "./manifest.js";

export const BLACKSMITH_BUILD_WORKFLOW_DEFAULT = "hobo-build-blacksmith.yml";
export const BLACKSMITH_CACHE_LANE = "sticky-disk";
export const BUILD_CACHE_LANE_OBSERVED = "build.CacheLaneObserved";

export interface CacheLaneFact {
	readonly type: typeof BUILD_CACHE_LANE_OBSERVED;
	readonly buildId: string;
	readonly providerId: string;
	readonly runId: number;
	readonly cacheLane: string;
	readonly source: "declared-provider";
}

export interface BlacksmithBuildMachineProviderOptions {
	readonly client: GithubActionsClient;
	readonly owner: string;
	readonly id?: string;
	readonly workflow?: string;
	readonly ref?: string;
	readonly runsOn?: string;
	readonly creditBudget?: CreditBudget;
	readonly tracking?: RunTrackingOptions;
	readonly onFact?: (fact: CacheLaneFact) => void;
}

export function createBlacksmithBuildMachineProvider(
	options: BlacksmithBuildMachineProviderOptions,
): BuildMachineProvider {
	const id = options.id ?? BLACKSMITH_PROVIDER_ID;
	const workflow = options.workflow ?? BLACKSMITH_BUILD_WORKFLOW_DEFAULT;
	const ref = options.ref ?? "main";
	const runsOn = options.runsOn ?? BLACKSMITH_RUNS_ON_DEFAULT;
	const creditBudget = options.creditBudget ?? {
		remainingUnits: Number.POSITIVE_INFINITY,
	};

	return {
		id,
		category: BUILD_MACHINE_CATEGORY,
		capabilityManifest() {
			return executionHostManifest(BUILD_MACHINE_CATEGORY, { providerId: id });
		},
		async execute(build: ExecutionHostBuild): Promise<ImageRef> {
			if (build.buildId.length === 0) {
				throw new Error(
					"runner-blacksmith: build.buildId must be a non-empty string",
				);
			}
			const estimatedUnits = build.estimatedUnits ?? 1;
			if ((creditBudget.remainingUnits ?? 0) < estimatedUnits) {
				throw new CreditExhaustedError(id, build.buildId, estimatedUnits);
			}

			const imageName = build.imageName ?? build.buildId;
			const dispatched = await options.client.dispatchWorkflowRun({
				workflow: build.workflow ?? workflow,
				ref: build.ref ?? ref,
				inputs: {
					...build.inputs,
					build_id: build.buildId,
					image: imageName,
					runs_on: runsOn,
				},
			});
			const run = await trackWorkflowRun(
				options.client,
				dispatched,
				options.tracking,
			);
			if (run.conclusion !== "success") {
				throw new Error(
					`runner-blacksmith: build run ${run.id} concluded ${run.conclusion ?? "unknown"} — no image published`,
				);
			}
			const digest = await options.client.latestContainerDigest(imageName);
			creditBudget.remainingUnits -= estimatedUnits;
			options.onFact?.({
				type: BUILD_CACHE_LANE_OBSERVED,
				buildId: build.buildId,
				providerId: id,
				runId: run.id,
				cacheLane: BLACKSMITH_CACHE_LANE,
				source: "declared-provider",
			});
			return {
				mediaType: OCI_IMAGE_MANIFEST_MEDIA_TYPE,
				uri: `oci://ghcr.io/${options.owner}/${imageName}@${digest}`,
				digest,
			};
		},
	};
}
