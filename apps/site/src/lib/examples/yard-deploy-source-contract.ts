export type YardDeploySource = {
	readonly targetId: string;
	readonly sourcePath: string;
	readonly source: string;
	readonly moduleSpecifier: string;
};

export function yardDeployByTarget(
	sources: readonly YardDeploySource[],
): ReadonlyMap<string, YardDeploySource> {
	return new Map(sources.map((entry) => [entry.targetId, entry]));
}

export type PoolDeploySourceText = {
	readonly pathLabel: string;
	readonly source: string;
};

export function composePoolDeploySource(input: {
	readonly provision: readonly { readonly target: { readonly id: string } }[];
	readonly yards: readonly {
		readonly targetId: string;
		readonly moduleSpecifier?: string;
	}[];
}): PoolDeploySourceText {
	const pathLabel = "examples/try-site/station.deploy.ts";
	const selected = new Set(input.provision.map(({ target }) => target.id));
	if (selected.size === 0) {
		return {
			pathLabel,
			source: "Select a Yard to see its Station declaration.",
		};
	}
	const modules = new Map(
		input.yards.map((yard) => [yard.targetId, yard.moduleSpecifier]),
	);
	const imports: string[] = [];
	const names: string[] = [];
	for (const id of selected) {
		const module = modules.get(id);
		if (!modules.has(id))
			throw new Error(`No Yard module registered for ${id}`);
		if (!module)
			return {
				pathLabel,
				source: `${id} supplies a preview catalog. Select targets with configured deployment modules to generate a Station.`,
			};
		const name = `yard${names.length + 1}`;
		imports.push(`import ${name} from ${JSON.stringify(module)};`);
		names.push(name);
	}
	return {
		pathLabel,
		source: [
			'import { defineStation } from "@hobo/stations/yard";',
			...imports,
			"",
			'export default defineStation("examples", {',
			`  yards: [${names.join(", ")}],`,
			"});",
			"",
		].join("\n"),
	};
}
