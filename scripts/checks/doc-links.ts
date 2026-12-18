import fs from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SCAN_PATHS = ["docs", "README.md", "CLAUDE.md", "AGENTS.md"];

type DocLinkProblem = {
	code: "broken-link" | "broken-anchor";
	file: string;
	line: number;
	message: string;
	target: string;
};

type CheckDocLinksOptions = {
	root: string;
	files?: string[] | undefined;
};

export async function checkDocLinks({ root, files }: CheckDocLinksOptions) {
	const problems: DocLinkProblem[] = [];

	for (const file of files ?? (await collectMarkdownFiles(root))) {
		const content = await readFile(path.join(root, file), "utf8");
		problems.push(...checkRelativeLinks(root, file, content));
	}

	return { problems };
}

export async function runDocLinkCheck(
	root: string,
	report: (line: string) => void,
) {
	const { problems } = await checkDocLinks({ root });
	for (const problem of problems) {
		report(
			`${problem.file}:${problem.line} ${problem.code} - ${problem.message}`,
		);
	}
	return problems.length === 0 ? 0 : 1;
}

function decodeLinkTarget(target: string): string {
	try {
		return decodeURI(target);
	} catch {
		return target;
	}
}

function checkRelativeLinks(root: string, file: string, content: string) {
	const problems: DocLinkProblem[] = [];
	const ownAnchors = extractAnchors(content);

	for (const match of content.matchAll(
		/\[[^\]]*]\((?!https?:\/\/|mailto:)<?([^)\s>]+)>?\)/g,
	)) {
		const raw = match[0];
		const line = lineNumberAt(content, match.index);
		const [linkPath = "", fragment] = decodeLinkTarget(match[1] ?? "").split(
			"#",
		);

		if (linkPath === "") {
			if (fragment !== undefined && !ownAnchors.has(fragment.toLowerCase())) {
				problems.push({
					code: "broken-anchor",
					file,
					line,
					target: raw,
					message: `missing anchor #${fragment} in ${file}`,
				});
			}
			continue;
		}

		if (!linkPath.endsWith(".md")) continue;

		const absoluteTarget = path.resolve(
			path.dirname(path.join(root, file)),
			linkPath,
		);

		if (!fs.existsSync(absoluteTarget)) {
			problems.push({
				code: "broken-link",
				file,
				line,
				target: linkPath,
				message: `missing markdown link target: ${linkPath}`,
			});
			continue;
		}

		if (
			fragment !== undefined &&
			!extractAnchors(fs.readFileSync(absoluteTarget, "utf8")).has(
				fragment.toLowerCase(),
			)
		) {
			problems.push({
				code: "broken-anchor",
				file,
				line,
				target: raw,
				message: `missing anchor #${fragment} in ${linkPath}`,
			});
		}
	}

	return problems;
}

function extractAnchors(markdown: string) {
	const anchors = new Set<string>();

	for (const line of markdown.split(/\r?\n/)) {
		const heading = line.match(/^#{1,6} +(.+?)[ #]*$/);
		if (!heading) continue;
		const text = heading[1];
		if (text === undefined) continue;
		const explicit = text.match(/^(.*?) *\{#([^}]+)\}$/);
		const explicitText = explicit?.[1];
		const explicitId = explicit?.[2];
		if (explicitId !== undefined) anchors.add(explicitId.toLowerCase());
		anchors.add(slugifyHeading(explicitText ?? text));
	}

	return anchors;
}

function slugifyHeading(heading: string) {
	return heading
		.toLowerCase()
		.replace(/[^a-z0-9\s_-]/g, "")
		.trim()
		.replace(/\s/g, "-");
}

function lineNumberAt(content: string, offset: number) {
	return content.slice(0, offset).split("\n").length;
}

async function collectMarkdownFiles(root: string) {
	const files: string[] = [];

	for (const scanPath of DEFAULT_SCAN_PATHS) {
		const absolute = path.join(root, scanPath);
		if (!fs.existsSync(absolute)) continue;
		if (scanPath.endsWith(".md")) files.push(scanPath);
		else files.push(...(await walkMarkdown(root, absolute)));
	}

	return files;
}

async function walkMarkdown(root: string, dir: string): Promise<string[]> {
	const found: string[] = [];

	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const absolute = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			found.push(...(await walkMarkdown(root, absolute)));
		} else if (entry.name.endsWith(".md")) {
			found.push(path.relative(root, absolute).split(path.sep).join("/"));
		}
	}

	return found;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	process.exitCode = await runDocLinkCheck(
		path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."),
		console.error,
	);
}
