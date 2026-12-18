import { toJson } from "@bufbuild/protobuf";
import {
	type CodegenEngine,
	type CodegenFixtureOptions,
	compareGeneratedTree,
	DriftEntrySchema,
	GENERATED_APP_MANIFEST,
	generateProjectArtifacts,
	writeFixtureProject,
} from "@hobo/codegen";
import { BuildError } from "./errors.js";

export async function assertGeneratedFresh(
	projectRoot: string,
	engine?: CodegenEngine,
): Promise<void> {
	const { layout, artifacts } = await generateProjectArtifacts(
		projectRoot,
		engine,
		() => {
			throw new BuildError(
				"HOBO_BUILD_CODEGEN_DRIFT",
				"generated tree drift detected; run hobo codegen to refresh _generated/",
				{ drift: [{ path: GENERATED_APP_MANIFEST, status: "missing" }] },
			);
		},
	);
	const drift = await compareGeneratedTree(
		projectRoot,
		artifacts,
		layout.generatedRoots,
		{ ownedFiles: layout.ownedFiles },
	);
	if (drift.length > 0) {
		throw new BuildError(
			"HOBO_BUILD_CODEGEN_DRIFT",
			"generated tree drift detected; run hobo codegen to refresh _generated/",
			{ drift: drift.map((entry) => toJson(DriftEntrySchema, entry)) },
		);
	}
}

export async function writeCodegenFixtureProject(
	projectRoot: string,
	options: CodegenFixtureOptions = {},
): Promise<void> {
	await writeFixtureProject(projectRoot, options);
}
