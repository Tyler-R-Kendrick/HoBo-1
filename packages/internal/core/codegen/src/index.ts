export { describeTrainables } from "./describe-trainables.js";
export { createProjectCodegenEngine } from "./engine.js";
export { type CodegenFixtureOptions, writeFixtureProject } from "./fixture.js";
export { packageDeclaration } from "./package-declaration.js";
export {
	generateProjectArtifacts,
	selectProjectCodegenEngine,
} from "./project-engine.js";
export {
	type CodegenDependencies,
	type CodegenRequest,
	runCodegen,
} from "./run-codegen.js";
export {
	compareGeneratedTree,
	recoverGeneratedTree,
	writeGeneratedTree,
} from "./tree.js";
export {
	type CodegenArtifact,
	CodegenArtifactSchema,
	type CodegenEngine,
	CodegenError,
	type CodegenReport,
	CodegenReportSchema,
	DriftEntrySchema,
	defaultCodegenLayout,
	TrainableStubSchema,
} from "./types.js";
export {
	createTypeScriptProjectCodegenEngine,
	GENERATED_APP_MANIFEST,
	GENERATED_APP_ROOT,
	packageTypeScriptAppArtifacts,
	selectTypeScriptProjectCodegenEngine,
	type TypeScriptProjectCodegenOptions,
} from "./typescript-project-engine.js";
