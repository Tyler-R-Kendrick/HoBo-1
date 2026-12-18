import { types } from "node:util";
import type {
	BindleForAlchemy,
	PrimitiveDeclaration,
} from "./bindle-contract.js";
import { AlchemyIacError } from "./errors.js";

export function withAlchemyTargetSelection<Entrypoint, Requirements>(
	bindle: BindleForAlchemy<Entrypoint, Requirements>,
	choices: Readonly<Record<string, true>>,
	kind: string,
	label: string,
	annotation: PrimitiveDeclaration["annotations"][number],
	retain?: (annotations: PrimitiveDeclaration["annotations"]) => boolean,
): BindleForAlchemy<Entrypoint, Requirements> {
	if (
		!choices ||
		// oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: provider choices cross an external boundary.
		typeof choices !== "object" ||
		types.isProxy(choices) ||
		Array.isArray(choices) ||
		Object.getOwnPropertySymbols(choices).length !== 0
	)
		throw new AlchemyIacError(
			"BINDLE_INVALID",
			`${label} choices must be a bounded record`,
		);
	const fields = Object.getOwnPropertyDescriptors(choices);
	const names = Object.keys(fields);
	if (
		names.length === 0 ||
		names.length > 256 ||
		names.some(
			(name) =>
				fields[name]?.value !== true || fields[name]?.enumerable !== true,
		)
	)
		throw new AlchemyIacError(
			"BINDLE_INVALID",
			`${label} choices must contain own true values`,
		);
	const resources: Record<string, PrimitiveDeclaration> = Object.create(null);
	for (const [name, declaration] of Object.entries(bindle.resources)) {
		if (!Object.hasOwn(fields, name)) {
			resources[name] = declaration;
			continue;
		}
		if (
			declaration.kind !== kind ||
			(declaration.annotations.length !== 0 &&
				!retain?.(declaration.annotations))
		)
			throw new AlchemyIacError(
				"BINDLE_INVALID",
				retain
					? `${label} choice must name a compatible ${kind} resource`
					: `${label} choice must name an unannotated ${kind} resource`,
			);
		resources[name] = Object.freeze({
			...declaration,
			annotations: Object.freeze([...declaration.annotations, annotation]),
		});
	}
	if (names.some((name) => !Object.hasOwn(resources, name)))
		throw new AlchemyIacError(
			"BINDLE_INVALID",
			`${label} choice names an unknown resource`,
		);
	const result = {
		name: bindle.name,
		resources: Object.freeze(resources),
		edges: bindle.edges,
		requirements: bindle.requirements,
		entrypoint: (name: string) => bindle.entrypoint(name),
	};
	return bindle.connectors === undefined
		? Object.freeze(result)
		: Object.freeze({ ...result, connectors: bindle.connectors });
}
