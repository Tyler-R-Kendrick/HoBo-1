import { existsSync, lstatSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { isJsonObject, isJsonString } from "@hobo/core/json";
import {
	isCliStarterId,
	renderCliStarterFiles,
	starterNameIssue,
} from "@hobo/patterns";
import { stableStringify } from "ts-autocode-grounding";
import { createProjectCodegenEngine } from "./engine.js";
import { recoverGeneratedTree } from "./tree.js";
import {
	CodegenArtifactSchema,
	type CodegenEngine,
	CodegenError,
	defaultCodegenLayout,
} from "./types.js";
import {
	createTypeScriptProjectCodegenEngine,
	GENERATED_APP_MANIFEST,
	prepareTypeScriptGeneration,
	selectTypeScriptProjectCodegenEngine,
} from "./typescript-project-engine.js";

export async function selectProjectCodegenEngine(
	projectRoot: string,
): Promise<CodegenEngine> {
	return resolveEngine(projectRoot, selectTypeScriptProjectCodegenEngine);
}

export async function generateProjectArtifacts(
	projectRoot: string,
	engine?: CodegenEngine,
	onMissingImprint?: () => never,
) {
	if (engine) await recoverGeneratedTree(projectRoot, engine.layout);
	const selected =
		engine ?? (await resolveEngine(projectRoot, prepareTypeScriptGeneration));
	const { layout } = selected;
	if (
		!engine &&
		onMissingImprint &&
		layout.files.manifest === GENERATED_APP_MANIFEST &&
		!lstatSync(join(projectRoot, GENERATED_APP_MANIFEST), {
			throwIfNoEntry: false,
		})
	) {
		onMissingImprint();
	}
	return { layout, artifacts: await selected.generate(projectRoot) };
}

async function resolveEngine(
	projectRoot: string,
	detect: (
		root: string,
	) => CodegenEngine | undefined | Promise<CodegenEngine | undefined>,
): Promise<CodegenEngine> {
	await recoverGeneratedTree(projectRoot);
	if (existsSync(join(projectRoot, defaultCodegenLayout().sources.zod)))
		return createProjectCodegenEngine();
	const inferTypeScript = async () =>
		(await detect(projectRoot)) ?? createProjectCodegenEngine();
	let source: string;
	try {
		source = await readFile(join(projectRoot, "hobo.bindle.json"), "utf8");
	} catch {
		return inferTypeScript();
	}
	let metadata: unknown;
	try {
		metadata = JSON.parse(source);
	} catch {
		return inferTypeScript();
	}
	if (
		!isJsonObject(metadata) ||
		metadata.schemaVersion !== "hobo.bindle/v1" ||
		!isJsonString(metadata.template)
	)
		return inferTypeScript();
	try {
		if (!isJsonString(metadata.name))
			throw new Error("starter name must be a string");
		const issue = starterNameIssue(metadata.name);
		if (issue) throw new Error(`Invalid starter project name: ${issue}`);
		if (!isCliStarterId(metadata.template))
			throw new Error(`Unknown starter ID "${metadata.template}".`);
		const files = renderCliStarterFiles({
			name: metadata.name,
			template: metadata.template,
		});
		const canonical = files.get("hobo.bindle.json");
		if (
			canonical === undefined ||
			stableStringify(JSON.parse(canonical)) !== stableStringify(metadata)
		) {
			return inferTypeScript();
		}
		const artifacts = [...files]
			.filter(([path]) => path.startsWith("src/_generated/"))
			.map(([path, content]) =>
				create(CodegenArtifactSchema, { path, content }),
			);
		const imprint = createTypeScriptProjectCodegenEngine({
			sourceOverrides: Object.fromEntries(
				artifacts.map((artifact) => [artifact.path, artifact.content]),
			),
		});
		return {
			layout: {
				...imprint.layout,
				generatedRoots: imprint.layout.generatedRoots,
				ownedFiles: artifacts.map((artifact) => artifact.path),
			},
			async generate(root) {
				return [...artifacts, ...(await imprint.generate(root))];
			},
			describeTrainables: (root) =>
				imprint.describeTrainables?.(root) ?? Promise.resolve([]),
		};
	} catch (error) {
		throw new CodegenError(
			"HOBO_CODEGEN_SOURCE_PARSE",
			error instanceof Error ? error.message : "Invalid starter metadata",
			{ file: "hobo.bindle.json" },
		);
	}
}
