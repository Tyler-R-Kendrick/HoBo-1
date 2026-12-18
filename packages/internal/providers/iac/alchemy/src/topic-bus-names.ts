import { types } from "node:util";
import { DURABLE_TOPIC_REDUCER_LIMITS } from "@hobo/runtime-core/durable-topic-reducer";
import { compareCodeUnits } from "./code-unit-order.js";
import { AlchemyIacError } from "./errors.js";

/* oxlint-disable anti-slop/no-runtime-typeof */
export function captureTopicBusNames(
	resourceNames: readonly string[],
): readonly string[] {
	if (
		types.isProxy(resourceNames) ||
		!Array.isArray(resourceNames) ||
		resourceNames.length < 2 ||
		resourceNames.length > DURABLE_TOPIC_REDUCER_LIMITS.topics ||
		Reflect.ownKeys(resourceNames).length !== resourceNames.length + 1
	)
		throw new AlchemyIacError(
			"BINDLE_GRAPH_UNSUPPORTED",
			"A bounded topic bus requires two or more named topics",
		);
	const names: string[] = [];
	for (let index = 0; index < resourceNames.length; index++) {
		const field = Object.getOwnPropertyDescriptor(resourceNames, String(index));
		if (
			!field ||
			!Object.hasOwn(field, "value") ||
			!field.enumerable ||
			typeof field.value !== "string" ||
			field.value.length === 0 ||
			field.value.length > 128 ||
			/[\p{Cc}\uD800-\uDFFF]/u.test(field.value) ||
			Buffer.byteLength(field.value) > 128
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"Invalid topic bus resource name",
			);
		names.push(field.value);
	}
	names.sort();
	if (new Set(names).size !== names.length)
		throw new AlchemyIacError(
			"BINDLE_GRAPH_UNSUPPORTED",
			"Duplicate topic bus resource name",
		);
	return Object.freeze(names);
}
/* oxlint-enable anti-slop/no-runtime-typeof */

export function captureTopicBusGroups(input: readonly (readonly string[])[]) {
	if (
		types.isProxy(input) ||
		!Array.isArray(input) ||
		input.length < 1 ||
		input.length > 128 ||
		Reflect.ownKeys(input).length !== input.length + 1
	)
		throw new AlchemyIacError(
			"BINDLE_GRAPH_UNSUPPORTED",
			"Topic buses must be a bounded, nonempty list",
		);
	const groups: (readonly string[])[] = [];
	const all = new Set<string>();
	for (let index = 0; index < input.length; index++) {
		const field = Object.getOwnPropertyDescriptor(input, String(index));
		if (!field || !Object.hasOwn(field, "value") || !field.enumerable)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"Topic bus entries must be own data",
			);
		const group = captureTopicBusNames(field.value);
		for (const name of group) {
			if (all.has(name))
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"Topic buses must not overlap",
				);
			all.add(name);
			if (all.size > 256)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"Topic buses exceed the resource limit",
				);
		}
		groups.push(group);
	}
	groups.sort((a, b) => compareCodeUnits(a[0] ?? "", b[0] ?? ""));
	return Object.freeze(groups);
}
