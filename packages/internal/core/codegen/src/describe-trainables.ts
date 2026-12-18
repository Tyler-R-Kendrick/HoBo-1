import { scanAmbientTrainableClasses } from "./ambient-trainables.js";
import { loadSourceModel } from "./engine.js";
import { buildTrainables, scanTrainableDirectives } from "./trainables.js";
import type { CodegenEngine } from "./types.js";

export async function describeTrainables(
	engine: CodegenEngine,
	projectRoot: string,
) {
	if (engine.describeTrainables) return engine.describeTrainables(projectRoot);
	const model = await loadSourceModel(projectRoot, engine.layout.sources);
	const directives = await scanTrainableDirectives(projectRoot, engine.layout);
	const ambient = await scanAmbientTrainableClasses(projectRoot, engine.layout);
	return buildTrainables(model, engine.layout, directives, ambient).stubs;
}
