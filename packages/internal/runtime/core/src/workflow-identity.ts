declare const workflowNameBrand: unique symbol;
declare const workflowRunIdBrand: unique symbol;
declare const workflowSeedBrand: unique symbol;

export type WorkflowName = string & { readonly [workflowNameBrand]: true };
export type WorkflowRunId = string & { readonly [workflowRunIdBrand]: true };
export type WorkflowSeed = string & { readonly [workflowSeedBrand]: true };

function nonEmpty(value: string, label: string): string {
	if (value.length === 0)
		throw new TypeError(`${label} must be a non-empty string`);
	return value;
}

export function workflowName(value: string): WorkflowName {
	return nonEmpty(value, "workflow name") as WorkflowName;
}

export function workflowRunId(value: string): WorkflowRunId {
	return nonEmpty(value, "workflow runId") as WorkflowRunId;
}

export function workflowSeed(value: string): WorkflowSeed {
	return nonEmpty(value, "workflow seed") as WorkflowSeed;
}
