import {
	type CollectedRecord,
	isCollectedRecord,
	isCollectedText,
	isInvocable,
} from "./collected.js";
import { TestHarnessError } from "./errors.js";
import { isHttpServedKind } from "./fidelity.js";

export interface TestTopologyNode {
	readonly alias: string;
	readonly kind: string;
	readonly dependsOn: readonly string[];
	readonly hasEntrypoint: boolean;
}

export interface TestTopology {
	readonly name: string;
	readonly nodes: readonly TestTopologyNode[];
	readonly unresolvedDependencies: readonly {
		readonly alias: string;
		readonly dependency: string;
	}[];
}

function stringList<T>(value: T): readonly string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((entry): entry is string => isCollectedText(entry));
}

function hasEntrypointFactory(bindle: CollectedRecord, alias: string): boolean {
	const entrypoint = bindle.entrypoint;
	if (!isInvocable(entrypoint)) return false;
	try {
		return isInvocable(entrypoint.call(bindle, alias));
	} catch {
		return false;
	}
}

export function parseTestTopology<T>(bindle: T): TestTopology {
	if (!isCollectedRecord(bindle)) {
		throw new TestHarnessError(
			"HARNESS_BINDLE_INVALID",
			"the harness was handed a value that is not a collected Bindle definition",
			"pass the object returned by `bindle(...)` from @hobo/bindles (an object with a `resources` record)",
		);
	}
	const resources = bindle.resources;
	if (!isCollectedRecord(resources)) {
		throw new TestHarnessError(
			"HARNESS_BINDLE_INVALID",
			"the collected Bindle has no `resources` record",
			"collect the Bindle before handing it to the harness; `definition.resources` must be a record of alias → resource record",
		);
	}

	const aliases = Object.keys(resources).sort();
	const declared = new Map<string, Set<string>>();
	const kinds = new Map<string, string>();
	for (const alias of aliases) declared.set(alias, new Set<string>());

	for (const alias of aliases) {
		const record = resources[alias];
		if (!isCollectedRecord(record) || !isCollectedText(record.kind)) {
			throw new TestHarnessError(
				"HARNESS_BINDLE_INVALID",
				`resource "${alias}" has no string \`kind\``,
				"every collected resource record carries `kind`; re-collect the Bindle rather than hand-building the record",
			);
		}
		kinds.set(alias, record.kind);
		const bucket = declared.get(alias);
		if (bucket === undefined) continue;
		for (const dependency of stringList(record.dependsOn)) {
			bucket.add(dependency);
		}
	}

	const edges = bindle.edges;
	if (Array.isArray(edges)) {
		for (const edge of edges) {
			if (!isCollectedRecord(edge)) continue;
			const { from, to } = edge;
			if (!isCollectedText(from) || !isCollectedText(to)) continue;
			declared.get(from)?.add(to);
		}
	}

	const unresolved: { readonly alias: string; readonly dependency: string }[] =
		[];
	const nodes: TestTopologyNode[] = [];

	for (const alias of aliases) {
		const kind = kinds.get(alias) ?? "";
		const all = [...(declared.get(alias) ?? new Set<string>())].sort();
		const inside = all.filter((dependency) => declared.has(dependency));
		for (const dependency of all) {
			if (!declared.has(dependency)) unresolved.push({ alias, dependency });
		}
		nodes.push(
			Object.freeze({
				alias,
				kind,
				dependsOn: Object.freeze(inside),
				hasEntrypoint:
					isHttpServedKind(kind) && hasEntrypointFactory(bindle, alias),
			}),
		);
	}

	const name = isCollectedText(bindle.name) ? bindle.name : "app";

	return Object.freeze({
		name,
		nodes: Object.freeze(nodes),
		unresolvedDependencies: Object.freeze(
			unresolved.map((entry) => Object.freeze(entry)),
		),
	});
}

export function deploymentOrder(topology: TestTopology): readonly string[] {
	const pending = new Map<string, Set<string>>();
	for (const node of topology.nodes) {
		pending.set(node.alias, new Set(node.dependsOn));
	}

	const ordered: string[] = [];
	while (pending.size > 0) {
		const ready = [...pending.entries()]
			.filter(([, deps]) => deps.size === 0)
			.map(([alias]) => alias)
			.sort();
		if (ready.length === 0) {
			throw new TestHarnessError(
				"HARNESS_CYCLIC_DEPENDENCY",
				`the collected graph has a dependency cycle among: ${[...pending.keys()].sort().join(", ")}`,
				"break the cycle in the Bindle — use `withReference(...)` for a non-ordering edge instead of `dependsOn(...)`",
			);
		}
		for (const alias of ready) {
			ordered.push(alias);
			pending.delete(alias);
		}
		for (const deps of pending.values()) {
			for (const alias of ready) deps.delete(alias);
		}
	}

	return Object.freeze(ordered);
}

export function teardownOrder(topology: TestTopology): readonly string[] {
	return Object.freeze([...deploymentOrder(topology)].reverse());
}
