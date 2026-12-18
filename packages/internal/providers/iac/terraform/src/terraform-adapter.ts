import {
	outputsToBindings as backendBindings,
	backendConformance,
	freezeBackendRecord as deepFreeze,
	stableBackendJson as stableJson,
	validateBackendReferences,
} from "@hobo/core/iac-program";
import { isJsonObject, isJsonString, type JsonValue } from "@hobo/core/json";
export const PINNED_TOFU_VERSION = "1.8.3";
export const PINNED_TERRAFORM_VERSION = "1.9.8";
export const IAC_PROGRAM_API_VERSION = "hobo.iac-program/v1";
export const ADAPTER_ID = "@hobo/iac-terraform";
export const HCL_PROVIDERS = Object.freeze(["terraform", "opentofu"] as const);

const OUTPUT_REF =
	/^\$\{resources\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_-]+)\}$/;

export class TerraformProgramError extends Error {
	code: string;

	constructor(code, message) {
		super(message);
		this.name = "TerraformProgramError";
		this.code = code;
	}
}

export class TerraformApplyError extends Error {
	code: string;

	constructor(code, message) {
		super(message);
		this.name = "TerraformApplyError";
		this.code = code;
	}
}

export class TerraformStateError extends Error {
	code: string;

	constructor(code, message) {
		super(message);
		this.name = "TerraformStateError";
		this.code = code;
	}
}

interface StoredState {
	readonly [key: string]: JsonValue;
}

interface ProgramOverrides {
	readonly resources?: JsonValue;
	readonly stackOutputs?: JsonValue;
	readonly [key: string]: JsonValue;
}

interface AdapterOptions {
	readonly stateBackend?: ReturnType<typeof createInMemoryStateBackend>;
	readonly engine?: EngineLike;
	readonly binary?: string;
	readonly toolchainVersion?: string;
}

interface EngineLike {
	readonly toolchainVersion?: string;
	readonly binary?: string;
	snapshot?(): JsonValue;
	preview(
		program: JsonValue,
	): Promise<{ changes: readonly unknown[] }> | { changes: readonly unknown[] };
	apply(
		program: JsonValue,
		expected: readonly unknown[],
	):
		| Promise<{ appliedChanges?: readonly unknown[]; outputs?: unknown }>
		| { appliedChanges?: readonly unknown[]; outputs?: unknown };
	refresh(program: JsonValue): JsonValue;
	destroy(program: JsonValue): JsonValue;
}

interface StateBackendOptions {
	readonly failOnWriteFor?: string;
}

interface EngineOptions {
	readonly stateBackend?: ReturnType<typeof createInMemoryStateBackend>;
	readonly lockHolder?: string;
	readonly failAfterResource?: string;
}

export function createTrivialIacProgram(overrides: ProgramOverrides = {}) {
	const base = {
		apiVersion: IAC_PROGRAM_API_VERSION,
		kind: "iac-program",
		provider: "opentofu",
		deploymentId: "trivial-demo",
		stack: "tenant/trivial-demo",
		resources: [
			{
				name: "hello",
				type: "hobo:trivial/greeting",
				provider: "local",
				inputs: { message: "hello-bindle" },
				outputs: ["greeting", "resourceId"],
			},
		],
		stackOutputs: {
			greeting: "${resources.hello.outputs.greeting}",
		},
	};

	return deepFreeze({
		...base,
		...structuredClone(overrides),
		resources: structuredClone(overrides.resources ?? base.resources),
		stackOutputs: structuredClone(overrides.stackOutputs ?? base.stackOutputs),
	});
}

export function createWorkspaceKey(program, resourceName) {
	const deploymentId = program.deploymentId ?? program.stack ?? "default";
	return `${deploymentId}/${resourceName}`;
}

export function createTerraformAdapter(options: AdapterOptions = {}) {
	const stateBackend = options.stateBackend ?? createInMemoryStateBackend();
	const engine = options.engine ?? createInMemoryHclEngine({ stateBackend });
	const binary = options.binary ?? engine.binary ?? "tofu";
	const engineVersion =
		engine.binary === undefined || engine.binary === binary
			? engine.toolchainVersion
			: undefined;
	const toolchainVersion =
		options.toolchainVersion ??
		engineVersion ??
		(binary === "terraform" ? PINNED_TERRAFORM_VERSION : PINNED_TOFU_VERSION);

	return deepFreeze({
		id: ADAPTER_ID,
		binary,
		toolchainVersion,
		stateBackend: stateBackend.describe(),
		snapshotState() {
			return engine.snapshot instanceof Function
				? engine.snapshot()
				: stateBackend.snapshot();
		},
		async preview(program) {
			const parsed = validateIacProgram(program);
			return engine.preview(parsed);
		},
		async apply(program) {
			const parsed = validateIacProgram(program);
			const expected = await engine.preview(parsed);
			const result = await engine.apply(parsed, expected.changes);

			if (!sameChanges(expected.changes, result.appliedChanges)) {
				const unexpected = result.appliedChanges.find(
					(change) =>
						!expected.changes.some((candidate) =>
							sameChange(candidate, change),
						),
				);
				throw new TerraformApplyError(
					"plan-apply-divergence",
					`plan/apply divergence: apply attempted unexpected resource ${unexpected?.resource ?? "unknown"}`,
				);
			}

			if (
				!isJsonObject(result.outputs) ||
				!isJsonObject(result.outputs.resources)
			)
				throw new TerraformApplyError(
					"invalid-outputs",
					"IaC apply did not return resource outputs",
				);
			return {
				...result.outputs,
				resources: result.outputs.resources,
				bindings: outputsToBindings(result.outputs),
			};
		},
		async refresh(program) {
			const parsed = validateIacProgram(program);
			return engine.refresh(parsed);
		},
		async destroy(program) {
			const parsed = validateIacProgram(program);
			return engine.destroy(parsed);
		},
	});
}

export function createInMemoryStateBackend(options: StateBackendOptions = {}) {
	const stores = new Map();
	const locks = new Map();

	return {
		kind: "memory",
		describe() {
			return deepFreeze({
				kind: "memory",
				lockHolder: locks.get("global") ?? null,
			});
		},
		read(workspaceKey) {
			return structuredClone(stores.get(workspaceKey) ?? { resources: {} });
		},
		write(workspaceKey, state) {
			if (options.failOnWriteFor === workspaceKey) {
				throw new TerraformStateError(
					"state-write-failed",
					`state write failed for ${workspaceKey}`,
				);
			}
			stores.set(workspaceKey, structuredClone(state));
		},
		holdLock(workspaceKey, holder) {
			const existing = locks.get(workspaceKey);
			if (existing && existing !== holder) {
				throw new TerraformStateError(
					"state-lock-held",
					`HCL state lock for ${workspaceKey} is held by ${existing}`,
				);
			}
			locks.set(workspaceKey, holder);
		},
		releaseLock(workspaceKey, holder) {
			if (locks.get(workspaceKey) === holder) {
				locks.delete(workspaceKey);
			}
		},
		snapshot() {
			return deepFreeze(Object.fromEntries(stores.entries()));
		},
	};
}

export function createInMemoryHclEngine(options: EngineOptions = {}) {
	const stateBackend = options.stateBackend ?? createInMemoryStateBackend();
	let driftWorkspaces = new Map();

	return {
		binary: "tofu",
		toolchainVersion: PINNED_TOFU_VERSION,
		stateBackend,
		snapshot() {
			return stateBackend.snapshot();
		},
		async preview(program) {
			const changes = [];

			for (const resource of program.resources) {
				const workspaceKey = createWorkspaceKey(program, resource.name);
				const state = stateBackend.read(workspaceKey);
				const diff = diffResource(resource, state);

				if (diff) {
					changes.push({
						op: diff.op,
						resource: resource.name,
						workspaceKey,
						reason: diff.reason,
					});
				}
			}

			for (const [workspaceKey, state] of Object.entries<StoredState>(
				stateBackend.snapshot(),
			)) {
				const resourceName = workspaceKey.split("/").at(-1);
				const stillDesired = program.resources.some(
					(resource) => resource.name === resourceName,
				);

				if (!stillDesired && Object.keys(state.resources ?? {}).length > 0) {
					changes.push({
						op: "delete",
						resource: resourceName,
						workspaceKey,
						reason: "extra-per-resource-workspace",
					});
				}
			}

			return deepFreeze({
				kind: "diff",
				provider: "terraform",
				model: "per-resource-workspace",
				changes,
				dirty: changes.length > 0,
			});
		},
		async apply(program, expectedChanges) {
			for (const resource of program.resources) {
				const workspaceKey = createWorkspaceKey(program, resource.name);
				stateBackend.holdLock(
					workspaceKey,
					options.lockHolder ?? "resource-actor:self",
				);
				const record = provisionedRecord(resource);

				try {
					stateBackend.write(workspaceKey, {
						resources: { [resource.name]: record },
					});
				} finally {
					stateBackend.releaseLock(
						workspaceKey,
						options.lockHolder ?? "resource-actor:self",
					);
				}

				if (options.failAfterResource === resource.name) {
					for (const candidate of program.resources) {
						driftWorkspaces.set(createWorkspaceKey(program, candidate.name), {
							reason:
								candidate.name === resource.name
									? "partial-apply-provisioned"
									: "not-applied-after-partial-failure",
						});
					}
					const next =
						program.resources[program.resources.indexOf(resource) + 1];
					throw new TerraformApplyError(
						"partial-apply",
						`partial apply failed after ${resource.name} before ${next?.name ?? "completion"}`,
					);
				}
			}

			driftWorkspaces = new Map();

			return {
				appliedChanges: structuredClone(expectedChanges),
				outputs: outputsFor(program, stateBackend),
			};
		},
		async refresh(program) {
			if (driftWorkspaces.size > 0) {
				return deepFreeze({
					kind: "drift-report",
					provider: "terraform",
					model: "per-resource-workspace",
					drifted: true,
					resources: [...driftWorkspaces.entries()].map(
						([workspaceKey, detail]) => ({
							name: workspaceKey.split("/").at(-1),
							workspaceKey,
							reason: detail.reason,
						}),
					),
				});
			}

			const drifted = [];
			for (const resource of program.resources) {
				const workspaceKey = createWorkspaceKey(program, resource.name);
				const state = stateBackend.read(workspaceKey);
				const diff = diffResource(resource, state);
				if (diff) {
					drifted.push({
						name: resource.name,
						workspaceKey,
						reason: diff.reason,
					});
				}
			}

			return deepFreeze({
				kind: "drift-report",
				provider: "terraform",
				model: "per-resource-workspace",
				drifted: drifted.length > 0,
				resources: drifted,
			});
		},
		async destroy(program) {
			const destroyed = {};
			const reverseOrder = [...program.resources].reverse();

			for (const resource of reverseOrder) {
				const workspaceKey = createWorkspaceKey(program, resource.name);
				const state = stateBackend.read(workspaceKey);
				const existing = state.resources?.[resource.name];

				destroyed[resource.name] = {
					id: existing?.id ?? resourceId(resource.name),
					workspaceKey,
					status: "destroyed",
					outputs: {},
				};

				stateBackend.write(workspaceKey, { resources: {} });
			}

			driftWorkspaces = new Map();

			return deepFreeze({
				kind: "outputs",
				provider: "terraform",
				model: "per-resource-workspace",
				resources: destroyed,
				stackOutputs: {},
				bindings: {},
			});
		},
	};
}

export function outputsToBindings(outputs) {
	return backendBindings(outputs);
}

export const runIacBackendConformance = backendConformance(
	"terraform",
	TerraformApplyError,
);

export function validateIacProgram(program) {
	if (!program || !isJsonObject(program)) {
		throw new TerraformProgramError(
			"invalid-program",
			"IacProgram must be an object",
		);
	}
	if (program.apiVersion !== IAC_PROGRAM_API_VERSION) {
		throw new TerraformProgramError(
			"invalid-api-version",
			`IacProgram apiVersion must be ${IAC_PROGRAM_API_VERSION}`,
		);
	}
	if (program.kind !== "iac-program") {
		throw new TerraformProgramError(
			"invalid-kind",
			"IacProgram kind must be iac-program",
		);
	}
	if (!HCL_PROVIDERS.includes(program.provider)) {
		throw new TerraformProgramError(
			"invalid-provider",
			`IacProgram provider must be one of ${HCL_PROVIDERS.join(", ")}`,
		);
	}
	if (!Array.isArray(program.resources) || program.resources.length === 0) {
		throw new TerraformProgramError(
			"empty-program",
			"IacProgram must include at least one resource",
		);
	}

	const resources = new Map();

	for (const resource of program.resources) {
		if (!resource?.name) {
			throw new TerraformProgramError(
				"invalid-resource",
				"IacProgram resource missing name",
			);
		}
		if (resources.has(resource.name)) {
			throw new TerraformProgramError(
				"duplicate-resource",
				`IacProgram includes duplicate resource ${resource.name}`,
			);
		}
		resources.set(resource.name, resource);
	}

	validateBackendReferences(program, resources, TerraformProgramError);
	return deepFreeze(structuredClone(program));
}

function diffResource(resource, state) {
	const existing = state.resources?.[resource.name];

	if (!existing) {
		return { op: "create", reason: "missing-from-per-resource-workspace" };
	}

	if (existing.specHash !== stableJson(resource)) {
		return { op: "update", reason: "spec-drift" };
	}

	return null;
}

function provisionedRecord(resource) {
	const outputs = {
		endpoint: `terraform://${resource.name}`,
		resourceId: resourceId(resource.name),
		greeting: resource.inputs?.message ?? `hello-${resource.name}`,
	};

	return {
		id: resourceId(resource.name),
		status: "provisioned",
		outputs,
		specHash: stableJson(resource),
	};
}

function outputsFor(program, stateBackend) {
	const resources = {};

	for (const resource of program.resources) {
		const workspaceKey = createWorkspaceKey(program, resource.name);
		const state = stateBackend.read(workspaceKey);
		const existing =
			state.resources?.[resource.name] ?? provisionedRecord(resource);

		resources[resource.name] = {
			id: existing.id,
			workspaceKey,
			status: existing.status,
			outputs: structuredClone(existing.outputs),
		};
	}

	const stackOutputs = resolveStackOutputs(
		program.stackOutputs ?? {},
		resources,
	);

	return deepFreeze({
		kind: "outputs",
		provider: "terraform",
		model: "per-resource-workspace",
		resources,
		stackOutputs,
		bindings: outputsToBindings({ resources, stackOutputs }),
	});
}

function resolveStackOutputs(stackOutputs, resources) {
	return Object.fromEntries(
		Object.entries(stackOutputs).map(([key, value]) => [
			key,
			resolveValue(value, resources),
		]),
	);
}

function resolveValue(value, resources) {
	const match = isJsonString(value) ? OUTPUT_REF.exec(value) : undefined;

	if (!match) {
		return structuredClone(value);
	}

	const [, resourceName, outputName] = match;
	return resources[resourceName].outputs[outputName];
}

function resourceId(name) {
	return `terraform:workspace:${name}`;
}

function sameChanges(left, right) {
	if (left.length !== right.length) {
		return false;
	}

	return left.every((change) =>
		right.some((candidate) => sameChange(candidate, change)),
	);
}

function sameChange(left, right) {
	return left.op === right.op && left.resource === right.resource;
}
