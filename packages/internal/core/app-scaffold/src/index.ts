import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { UsageError } from "@hobo/cli-shell/errors";
import { renderCliStarterFiles } from "@hobo/patterns";

import type {
	ProjectName,
	parseTemplateId,
	ScaffoldResult,
} from "./scaffold.js";

export class DestinationExistsError extends UsageError {
	constructor(message: string) {
		super(message, [
			"Pick an empty directory name, or pass `--force` to scaffold into a non-empty directory.",
		]);
	}
}

export async function scaffoldHoboProject(input: {
	readonly cwd: string;
	readonly name: ProjectName;
	readonly template: ReturnType<typeof parseTemplateId>;
	readonly force?: boolean;
}): Promise<ScaffoldResult> {
	const projectDir = path.resolve(input.cwd, input.name);
	const existing = await existingDirectory(projectDir);

	if (existing.exists && !existing.isDirectory) {
		throw new DestinationExistsError(
			`${projectDir} already exists and is not a directory.`,
		);
	}

	if (existing.exists && existing.entries.length > 0 && !input.force) {
		throw new DestinationExistsError(
			`${projectDir} already exists and is not empty. Use --force to write HoBo scaffold files without deleting unrelated files.`,
		);
	}

	const files = renderCliStarterFiles({
		name: input.name,
		template: input.template,
	});
	if (files.size === 0) {
		throw new Error(`catalog starter ${input.template} rendered no files`);
	}
	for (const [relativePath, content] of files) {
		await writeOwnedFile(projectDir, relativePath, content);
	}

	return {
		projectDir,
		name: input.name,
		template: input.template,
		createdFiles: [...files.keys()],
		offline: true,
		nextSteps: [
			`cd ${input.name}`,
			"npm install",
			"npm run typecheck",
			"npm test",
			"hobo dev",
		],
	};
}

export { validateScaffoldProject } from "@hobo/patterns";

export function isNotFound(cause: unknown): boolean {
	const boxed: { readonly code?: unknown } = Object(cause);
	return boxed.code === "ENOENT";
}

async function existingDirectory(projectDir: string) {
	try {
		const info = await stat(projectDir);
		return {
			exists: true,
			isDirectory: info.isDirectory(),
			entries: info.isDirectory() ? await readdir(projectDir) : [],
		};
	} catch (error) {
		if (isNotFound(error)) {
			const entries: string[] = [];
			return { exists: false, isDirectory: false, entries };
		}
		throw error;
	}
}

async function writeOwnedFile(
	root: string,
	relativePath: string,
	content: string,
) {
	await mkdir(path.dirname(path.join(root, relativePath)), { recursive: true });

	if (relativePath === ".gitignore") {
		await mergeGitignore(path.join(root, relativePath), content);
		return;
	}

	await writeFile(path.join(root, relativePath), content);
}

async function mergeGitignore(filePath: string, requiredContent: string) {
	const requiredLines = requiredContent.trimEnd().split("\n");
	let current = "";
	try {
		current = await readFile(filePath, "utf8");
	} catch (error) {
		if (!isNotFound(error)) {
			throw error;
		}
	}

	const currentLines =
		current.trimEnd() === "" ? [] : current.trimEnd().split(/\r?\n/);
	const mergedLines = [...currentLines];
	for (const line of requiredLines) {
		if (!mergedLines.includes(line)) {
			mergedLines.push(line);
		}
	}

	await writeFile(filePath, `${mergedLines.join("\n")}\n`);
}

export * from "./scaffold.js";
