import {
	CLOUD_EVENTS,
	collectStream,
	type DeploymentPlan,
	type IacDiff,
	type IacDriftReport,
	type IacOutputs,
	type IacProgram,
	type IacProvider,
} from "@hobo/control-plane";
import type {
	CloudProvider,
	EventEnvelope,
	EventStore,
	IacProgramDocument,
	ResourcePlan,
} from "@hobo/core";
import { createPulumiAutomationAdapter } from "@hobo/iac-pulumi";
import {
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "./json.js";

interface PulumiPreviewDiff {
	readonly changes: readonly unknown[];
	readonly dirty: boolean;
}
interface PulumiApplyOutputs {
	readonly resources: JsonObject;
	readonly stackOutputs?: JsonObject;
	readonly bindings?: JsonObject;
}
interface PulumiDriftReport {
	readonly drifted: boolean;
}
export interface PulumiAutomationAdapter {
	readonly id: string;
	preview(program: IacProgramDocument): Promise<PulumiPreviewDiff>;
	apply(program: IacProgramDocument): Promise<PulumiApplyOutputs>;
	destroy(program: IacProgramDocument): Promise<JsonValue>;
	refresh(program: IacProgramDocument): Promise<PulumiDriftReport>;
	snapshotState?(): JsonObject;
}

export interface PulumiBackedIacProviderOptions {
	readonly store: EventStore;
	readonly providers: readonly CloudProvider[];

	readonly adapter?: PulumiAutomationAdapter;
}

function planFromStream(
	events: readonly EventEnvelope[],
): DeploymentPlan | undefined {
	let plan: DeploymentPlan | undefined;
	for (const event of events) {
		if (event.type === CLOUD_EVENTS.DeploymentPlanned) {
			plan = (event.data as { plan: DeploymentPlan }).plan;
		}
	}
	return plan;
}

function toIacOutputs(result: PulumiApplyOutputs): IacOutputs {
	const outputs: IacOutputs = {};
	for (const [key, value] of Object.entries(result.stackOutputs ?? {})) {
		if (isJsonString(value)) outputs[key] = value;
	}
	for (const [key, value] of Object.entries(result.bindings ?? {})) {
		if (isJsonString(value)) outputs[key] = value;
	}
	return outputs;
}

export function createPulumiBackedIacProvider(
	options: PulumiBackedIacProviderOptions,
): IacProvider {
	const { store } = options;
	let adapter = options.adapter;
	if (adapter === undefined) {
		adapter = createPulumiAutomationAdapter() as PulumiAutomationAdapter;
	}
	const providersById = new Map<string, CloudProvider>(
		options.providers.map((provider) => [provider.id, provider]),
	);

	async function realizeFor(
		program: IacProgram,
	): Promise<IacProgramDocument | undefined> {
		const events = await collectStream(
			store,
			`deployment:${program.deploymentId}`,
		);
		const plan = planFromStream(events);
		const resource = plan?.resources.find((r) => r.name === program.resourceId);
		if (!resource) {
			return undefined;
		}
		const provider =
			providersById.get(program.provider) ??
			providersById.get(resource.provider);
		if (!provider) {
			throw new Error(
				`pulumi-iac-provider: no realize()-capable provider for ${program.provider}`,
			);
		}
		const { realizationParameters, ...planned } = resource;
		const resourcePlan: ResourcePlan = {
			...planned,
			deploymentId: program.deploymentId,
			...(realizationParameters !== undefined
				? {
						realizationParameters: parseJsonObject(
							JSON.stringify(realizationParameters),
						),
					}
				: undefined),
		};
		const { iac } = provider.realize(resourcePlan);
		return iac;
	}

	return {
		id: `pulumi-backed:${adapter.id}`,
		async preview(program: IacProgram): Promise<IacDiff> {
			const iac = await realizeFor(program);
			if (iac === undefined) {
				return {
					summary: `no stored plan for ${program.resourceId}; nothing to preview`,
					changes: 0,
				};
			}
			const diff = await adapter.preview(iac);
			return {
				summary: `pulumi preview ${program.resourceId} (${program.stackName})`,
				changes: diff.changes.length,
			};
		},
		async apply(program: IacProgram): Promise<IacOutputs> {
			const iac = await realizeFor(program);
			if (iac === undefined) {
				throw new Error(
					`pulumi-iac-provider: cannot apply ${program.resourceId}: no deployment.Planned fact for ${program.deploymentId}`,
				);
			}
			const result = await adapter.apply(iac);
			return toIacOutputs(result);
		},
		async destroy(program: IacProgram): Promise<void> {
			const iac = await realizeFor(program);
			if (iac === undefined) {
				return;
			}
			await adapter.destroy(iac);
		},
		async refresh(program: IacProgram): Promise<IacDriftReport> {
			const iac = await realizeFor(program);
			if (iac === undefined) {
				return { drift: false, observed: {} };
			}
			const report = await adapter.refresh(iac);
			return { drift: Boolean(report.drifted), observed: {} };
		},
	};
}
