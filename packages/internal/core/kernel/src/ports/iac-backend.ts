import { isJsonObject, type JsonObject } from "../json.js";

interface ResourceOutcome {
	readonly status?: string;
	readonly outputs?: JsonObject;
}
export interface BackendFixture<Program> {
	program: Program;
	adapter: {
		preview(program: Program): Promise<{ kind: string; dirty: boolean }>;
		apply(
			program: Program,
		): Promise<{ kind: string; resources: object; bindings: object }>;
		refresh(program: Program): Promise<{ kind: string; drifted: boolean }>;
		destroy(
			program: Program,
		): Promise<{ kind: string; resources: Record<string, ResourceOutcome> }>;
	};
}
export function outputsToBindings(outputs: {
	resources?: Record<string, ResourceOutcome>;
	stackOutputs?: JsonObject;
}) {
	const resourceBindings = Object.entries<ResourceOutcome>(
		outputs.resources ?? {},
	).flatMap(([resourceName, resource]) =>
		Object.entries(resource.outputs ?? {}).flatMap(([outputName, value]) => [
			[`${resourceName}.${outputName}`, value] as const,
			[`\${resources.${resourceName}.outputs.${outputName}}`, value] as const,
		]),
	);
	const stackBindings = Object.entries(outputs.stackOutputs ?? {}).map(
		([key, value]) => [`stack.${key}`, value] as const,
	);
	const bindings: JsonObject = Object.fromEntries([
		...resourceBindings,
		...stackBindings,
	]);
	return deepFreeze(bindings);
}
export function backendConformance(
	provider: string,
	ApplyError: new (code: string, message: string) => Error,
) {
	function assertConformance(condition: boolean, assertion: string) {
		if (!condition) {
			throw new ApplyError(
				"conformance-failed",
				`IaC backend conformance assertion failed: ${assertion}`,
			);
		}
	}
	return async function runIacBackendConformance<Program>({
		adapter,
		program,
	}: BackendFixture<Program>) {
		const preview = await adapter.preview(program);
		assertConformance(preview.kind === "diff" && preview.dirty, "preview-diff");

		const outputs = await adapter.apply(program);
		assertConformance(
			outputs.kind === "outputs" && Object.keys(outputs.resources).length > 0,
			"apply-outputs",
		);
		assertConformance(
			outputs.bindings && Object.keys(outputs.bindings).length > 0,
			"binding-outputs",
		);

		const refresh = await adapter.refresh(program);
		assertConformance(
			refresh.kind === "drift-report" && refresh.drifted === false,
			"refresh-clean",
		);

		const destroy = await adapter.destroy(program);
		assertConformance(
			destroy.kind === "outputs" &&
				Object.values<ResourceOutcome>(destroy.resources).every(
					(resource) => resource.status === "destroyed",
				),
			"destroy-clean",
		);

		return deepFreeze({
			suite: "@hobo/testing-conformance/iac-backend",
			provider,
			passed: true,
			assertions: [
				"preview-diff",
				"apply-outputs",
				"binding-outputs",
				"refresh-clean",
				"destroy-clean",
			],
		});
	};
}
export function stableJson<T>(value: T): string {
	if (Array.isArray(value)) {
		return `[${value.map((item) => stableJson(item)).join(",")}]`;
	}
	if (value && isJsonObject(value)) {
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
			.join(",")}}`;
	}

	return JSON.stringify(value);
}
export function deepFreeze<T>(value: T): T {
	if (!value || !isJsonObject(value) || Object.isFrozen(value)) {
		return value;
	}

	Object.freeze(value);

	for (const child of Object.values(value)) {
		deepFreeze(child);
	}

	return value;
}
